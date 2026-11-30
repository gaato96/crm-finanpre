-- ================================================================
-- RENDIMAX CRM v16 — PLAZOS DE INVERSIÓN Y ASISTENTE IA
-- Ejecutar DESPUÉS de v15_migration.sql. Es re-ejecutable.
-- ================================================================
-- 1. Plazos al estilo plazo fijo: el inversor elige por cuántos meses
--    inmoviliza el capital y obtiene una tasa mejor cuanto más largo el plazo.
--    Las bonificaciones por plazo se configuran desde el panel.
-- 2. Registro de uso del asistente IA del portal, para limitar consultas
--    por inversor y por día (cada consulta tiene un costo).
-- ================================================================


-- ================================================================
-- 1. PLAZO DEL CONTRATO
-- ================================================================
ALTER TABLE public.contracts
  ADD COLUMN IF NOT EXISTS term_months INTEGER NOT NULL DEFAULT 1;

ALTER TABLE public.contracts DROP CONSTRAINT IF EXISTS contracts_term_months_check;
ALTER TABLE public.contracts ADD CONSTRAINT contracts_term_months_check
  CHECK (term_months BETWEEN 1 AND 60);

-- Configuración por defecto de plazos y bonificaciones (en puntos
-- porcentuales que se suman a la tasa mensual base de cada moneda)
INSERT INTO public.system_settings (key, value, updated_at)
VALUES (
  'investment_terms',
  '{
    "options": [
      {"months": 1,  "ars_bonus": 0,   "usd_bonus": 0,    "enabled": true},
      {"months": 3,  "ars_bonus": 0.3, "usd_bonus": 0.15, "enabled": true},
      {"months": 6,  "ars_bonus": 0.6, "usd_bonus": 0.3,  "enabled": true},
      {"months": 12, "ars_bonus": 1.0, "usd_bonus": 0.5,  "enabled": true}
    ]
  }'::jsonb,
  NOW()
)
ON CONFLICT (key) DO NOTHING;

-- La landing y el registro muestran los plazos sin estar logueados
CREATE OR REPLACE FUNCTION public.get_public_settings()
RETURNS JSONB
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT COALESCE(
    jsonb_object_agg(key, value),
    '{}'::jsonb
  )
  FROM public.system_settings
  WHERE key IN ('monthly_yield_config', 'valuation_config', 'investment_terms');
$$;

GRANT EXECUTE ON FUNCTION public.get_public_settings() TO anon, authenticated;


-- La reinversión automática renueva con el MISMO plazo y la misma tasa
CREATE OR REPLACE FUNCTION public.check_and_reinvest_expired_contracts()
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  r RECORD;
  v_new_end_date DATE;
  v_accrued_capital NUMERIC(15,2);
  v_next_venc DATE;
  v_duration INTEGER;
  v_new_id UUID;
  v_count INTEGER := 0;
  v_enabled BOOLEAN;
BEGIN
  SELECT COALESCE((value->>'auto_reinvest')::BOOLEAN, TRUE) INTO v_enabled
  FROM public.system_settings WHERE key = 'automation_config';
  IF v_enabled IS FALSE THEN
    RETURN 0;
  END IF;

  FOR r IN
    SELECT * FROM public.contracts
    WHERE status = 'activo'
      AND kind = 'inversion'
      AND end_date < CURRENT_DATE
      AND withdrawal_requested_at IS NULL
  LOOP
    v_duration := GREATEST(1, (r.end_date - r.start_date));

    v_accrued_capital := ROUND(
      r.initial_capital * POWER(1 + (r.monthly_rate / 100.0), v_duration::NUMERIC / 30.0), 2
    );

    v_next_venc := r.end_date + v_duration;
    IF EXTRACT(ISODOW FROM v_next_venc) = 6 THEN v_new_end_date := v_next_venc + 2;
    ELSIF EXTRACT(ISODOW FROM v_next_venc) = 7 THEN v_new_end_date := v_next_venc + 1;
    ELSE v_new_end_date := v_next_venc;
    END IF;

    UPDATE public.contracts SET status = 'reinvertido', current_capital = v_accrued_capital
    WHERE id = r.id;

    INSERT INTO public.contracts (
      client_id, asset_id, initial_capital, current_capital, currency,
      monthly_rate, start_date, end_date, status, template_id, kind, term_months
    ) VALUES (
      r.client_id, r.asset_id, v_accrued_capital, v_accrued_capital, r.currency,
      r.monthly_rate, r.end_date, v_new_end_date, 'activo', r.template_id, 'inversion',
      COALESCE(r.term_months, 1)
    )
    RETURNING id INTO v_new_id;

    INSERT INTO public.contract_events (contract_id, event_type, metadata)
    VALUES (r.id, 'generated', jsonb_build_object(
      'reason', 'Reinversión automática al vencimiento',
      'accrued_capital', v_accrued_capital,
      'new_contract_id', v_new_id,
      'new_end_date', v_new_end_date,
      'term_months', COALESCE(r.term_months, 1)
    ));

    v_count := v_count + 1;
  END LOOP;

  RETURN v_count;
END;
$$;


-- Un plazo inmovilizado no se paga antes del vencimiento, salvo que el
-- administrador fuerce un rescate anticipado (queda registrado como tal).
-- Se agrega un parámetro: CREATE OR REPLACE crearía una sobrecarga, así que
-- primero se elimina la firma anterior.
DROP FUNCTION IF EXISTS public.confirm_withdrawal(UUID, NUMERIC);

CREATE OR REPLACE FUNCTION public.confirm_withdrawal(
  p_contract_id UUID,
  p_amount NUMERIC DEFAULT NULL,
  p_force BOOLEAN DEFAULT FALSE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_role TEXT;
  v_contract public.contracts%ROWTYPE;
  v_paid NUMERIC;
  v_early BOOLEAN;
BEGIN
  v_role := public.get_my_role();
  IF v_role IS NULL OR v_role NOT IN ('admin', 'vendedor') THEN
    RAISE EXCEPTION 'Sólo el personal autorizado puede confirmar un retiro';
  END IF;

  SELECT * INTO v_contract FROM public.contracts WHERE id = p_contract_id;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('error', 'El contrato no existe');
  END IF;
  IF v_contract.status NOT IN ('retiro_solicitado', 'vencido') THEN
    RETURN jsonb_build_object('error', 'Este contrato no tiene un retiro pendiente');
  END IF;

  v_early := COALESCE(v_contract.term_months, 1) > 1 AND CURRENT_DATE < v_contract.end_date;

  IF v_early AND NOT COALESCE(p_force, FALSE) THEN
    RETURN jsonb_build_object(
      'error', 'Plazo inmovilizado hasta el ' || to_char(v_contract.end_date, 'DD/MM/YYYY')
               || '. Para pagarlo antes hay que confirmarlo como rescate anticipado.',
      'locked_until', v_contract.end_date,
      'requires_force', TRUE
    );
  END IF;

  -- Un rescate anticipado sólo lo decide un administrador
  IF v_early AND v_role <> 'admin' THEN
    RAISE EXCEPTION 'Sólo un administrador puede autorizar un rescate anticipado';
  END IF;

  v_paid := COALESCE(p_amount, public.contract_accrued_capital(p_contract_id));

  UPDATE public.contracts
  SET status = 'retirado',
      withdrawal_confirmed_at = NOW(),
      current_capital = v_paid
  WHERE id = p_contract_id;

  INSERT INTO public.contract_events (contract_id, event_type, metadata)
  VALUES (p_contract_id, 'withdrawal_confirmed',
          jsonb_build_object(
            'amount', v_paid, 'confirmed_at', NOW(), 'by', auth.uid(),
            'early_redemption', v_early, 'term_months', v_contract.term_months
          ));

  INSERT INTO public.ledger_entries (
    direction, concept, amount, currency, client_id, contract_id, notes, created_by
  ) VALUES (
    'out', 'retiro_inversion', v_paid, v_contract.currency,
    v_contract.client_id, p_contract_id,
    CASE WHEN v_early
      THEN 'Rescate anticipado de plazo de ' || v_contract.term_months || ' meses'
      ELSE 'Pago de capital e intereses al inversor'
    END,
    auth.uid()
  );

  RETURN jsonb_build_object('success', TRUE, 'amount', v_paid, 'early_redemption', v_early);
END;
$$;

GRANT EXECUTE ON FUNCTION public.confirm_withdrawal(UUID, NUMERIC, BOOLEAN) TO authenticated;


-- ================================================================
-- 2. USO DEL ASISTENTE IA
-- ================================================================
CREATE TABLE IF NOT EXISTS public.assistant_usage (
  user_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  usage_date DATE NOT NULL DEFAULT CURRENT_DATE,
  message_count INTEGER NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, usage_date)
);

ALTER TABLE public.assistant_usage ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Admin lee uso del asistente" ON public.assistant_usage;
CREATE POLICY "Admin lee uso del asistente"
ON public.assistant_usage FOR SELECT USING (public.get_my_role() = 'admin');

DROP POLICY IF EXISTS "Inversor lee su uso del asistente" ON public.assistant_usage;
CREATE POLICY "Inversor lee su uso del asistente"
ON public.assistant_usage FOR SELECT USING (user_id = auth.uid());

REVOKE ALL ON public.assistant_usage FROM anon;

-- Reserva un mensaje de forma atómica: dos pestañas abiertas no pueden
-- pasarse del cupo diario por correr al mismo tiempo.
CREATE OR REPLACE FUNCTION public.reserve_assistant_message(p_user_id UUID, p_daily_limit INTEGER)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_count INTEGER;
BEGIN
  INSERT INTO public.assistant_usage (user_id, usage_date, message_count)
  VALUES (p_user_id, CURRENT_DATE, 0)
  ON CONFLICT (user_id, usage_date) DO NOTHING;

  UPDATE public.assistant_usage
  SET message_count = message_count + 1, updated_at = NOW()
  WHERE user_id = p_user_id
    AND usage_date = CURRENT_DATE
    AND message_count < p_daily_limit
  RETURNING message_count INTO v_count;

  IF v_count IS NULL THEN
    RETURN jsonb_build_object('allowed', FALSE, 'remaining', 0);
  END IF;

  RETURN jsonb_build_object('allowed', TRUE, 'remaining', p_daily_limit - v_count);
END;
$$;

CREATE OR REPLACE FUNCTION public.record_assistant_tokens(
  p_user_id UUID, p_input INTEGER, p_output INTEGER
)
RETURNS VOID
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  UPDATE public.assistant_usage
  SET input_tokens = input_tokens + COALESCE(p_input, 0),
      output_tokens = output_tokens + COALESCE(p_output, 0),
      updated_at = NOW()
  WHERE user_id = p_user_id AND usage_date = CURRENT_DATE;
$$;

-- Sólo el servidor (clave de servicio) las ejecuta: el navegador no puede
-- reservar ni descontar cupo por su cuenta.
REVOKE EXECUTE ON FUNCTION public.reserve_assistant_message(UUID, INTEGER) FROM anon, authenticated;
REVOKE EXECUTE ON FUNCTION public.record_assistant_tokens(UUID, INTEGER, INTEGER) FROM anon, authenticated;


-- ================================================================
-- VERIFICACIÓN
-- ================================================================
-- SELECT term_months, count(*) FROM public.contracts GROUP BY 1;
-- SELECT value FROM public.system_settings WHERE key = 'investment_terms';
-- SELECT public.get_public_settings() -> 'investment_terms';
