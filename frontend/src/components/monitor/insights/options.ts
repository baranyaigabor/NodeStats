/**
 * Narrows the text a form control reports to one of the options it offers.
 * @module
 */

/**
 * Reads the value of a select or a segmented control.
 * @param options Values the control offers.
 * @param value Value the control reported.
 * @param fallback Option to use when the value is not offered, which only a stale control can cause.
 */
export function parseOption<Option extends string>(
    options: readonly Option[],
    value: string,
    fallback: Option,
): Option {
    return options.find((option) => option === value) ?? fallback
}
