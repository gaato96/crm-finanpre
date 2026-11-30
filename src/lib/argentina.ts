/**
 * Validaciones de identificadores argentinos.
 *
 * Un CBU o un CUIT con un dígito cambiado pasa cualquier validación de
 * "tiene 22/11 números" y termina en un contrato o, peor, en los datos de
 * transferencia que ve el inversor. Los dos llevan dígitos verificadores:
 * acá se controlan.
 */

const digitsOnly = (value: string) => (value ?? '').replace(/\D/g, '')

function blockCheck(digits: string, weights: number[]): number {
  const sum = weights.reduce((acc, w, i) => acc + Number(digits[i]) * w, 0)
  return (10 - (sum % 10)) % 10
}

/**
 * Valida un CBU (22 dígitos con dos verificadores, BCRA).
 * Los CVU de billeteras virtuales empiezan con "000": se exige el largo y el
 * verificador de la cuenta, porque el primer bloque no corresponde a un banco.
 */
export function isValidCbu(value: string): boolean {
  const cbu = digitsOnly(value)
  if (cbu.length !== 22) return false

  const accountOk =
    blockCheck(cbu.slice(8, 21), [3, 9, 7, 1, 3, 9, 7, 1, 3, 9, 7, 1, 3]) === Number(cbu[21])

  if (cbu.startsWith('000')) return accountOk

  const bankOk = blockCheck(cbu.slice(0, 7), [7, 1, 3, 9, 7, 1, 3]) === Number(cbu[7])
  return bankOk && accountOk
}

/** Valida un CUIT/CUIL (11 dígitos con verificador, AFIP). */
export function isValidCuit(value: string): boolean {
  const cuit = digitsOnly(value)
  if (cuit.length !== 11) return false

  const weights = [5, 4, 3, 2, 7, 6, 5, 4, 3, 2]
  const sum = weights.reduce((acc, w, i) => acc + Number(cuit[i]) * w, 0)
  let check = 11 - (sum % 11)
  if (check === 11) check = 0
  if (check === 10) return false // AFIP no emite CUIT con este resultado

  return check === Number(cuit[10])
}

/** Alias de CBU: 6 a 20 caracteres, letras, números, puntos y guiones. */
export function isValidCbuAlias(value: string): boolean {
  return /^[a-zA-Z0-9.-]{6,20}$/.test((value ?? '').trim())
}

/** Formatea un CUIT como 20-12345678-9. */
export function formatCuit(value: string): string {
  const d = digitsOnly(value)
  if (d.length !== 11) return value
  return `${d.slice(0, 2)}-${d.slice(2, 10)}-${d.slice(10)}`
}
