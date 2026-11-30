// Job data written by other languages can hold numbers a JavaScript number can't: ids past 2^53,
// or amounts like 1.10 whose text matters. These keep such a number's text, so showing, editing
// and copying a job never rewrites it.

const raw = JSON as unknown as {
  rawJSON?: (text: string) => { readonly rawJSON: string }
  isRawJSON?: (value: unknown) => boolean
}

/**
 * JSON.parse, except that a number whose text a JavaScript number would change becomes a
 * JSON.rawJSON value, which JSON.stringify writes back as it was. Where the runtime can't do that
 * (a browser older than Safari 18.4 or Firefox 135) and an integer would be rounded, it throws.
 */
export function parseExact(text: string): unknown {
  return JSON.parse(text, (_key, value: unknown, context?: { source?: string }) => {
    if (typeof value !== 'number') return value
    const source = context?.source
    if (source !== undefined && raw.rawJSON) return source === String(value) ? value : raw.rawJSON(source)
    if (Number.isSafeInteger(value) || !Number.isInteger(value)) return value
    throw new Error('This browser rounds numbers this large; use a current browser to see or change them exactly')
  })
}

/** A number parseExact kept as text; its text is in .rawJSON. */
export function isRawNumber(value: unknown): value is { readonly rawJSON: string } {
  return !!raw.isRawJSON?.(value)
}
