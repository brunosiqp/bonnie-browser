/** The shape of the interface texts. */

/**
 * A text that depends on a number. The form is picked by `Intl.PluralRules` from the `count`
 * parameter; a category a locale does not spell out falls back to `other`.
 */
export interface PluralMessage {
  readonly zero?: string;
  readonly one: string;
  readonly two?: string;
  readonly few?: string;
  readonly many?: string;
  readonly other: string;
}

export type Message = string | PluralMessage;

/** The texts of one area in one locale, by full key (`area.name`). */
export type Catalog = Readonly<Record<string, Message>>;

/**
 * The catalog another locale must provide for a source catalog: the same keys, a plain text
 * where the source has one and plural forms where the source has them.
 */
export type SameKeys<T> = { readonly [K in keyof T]: T[K] extends string ? string : PluralMessage };

export type MessageParams = Readonly<Record<string, string | number>>;
