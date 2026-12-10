/**
 * @param {unknown} value
 * @returns {value is {message: string}}
 */
export const hasMessage = value =>
    typeof value === 'object' && value !== null && 'message' in value && typeof value.message === 'string'

/** @param {unknown} value */
export const errorMessage = value => (hasMessage(value) ? value.message : String(value))
