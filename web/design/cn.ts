/** Joins truthy class names. The only class-name helper in web/. */
export const cn = (...names: (string | false | null | undefined)[]) =>
  names.filter(Boolean).join(' ')
