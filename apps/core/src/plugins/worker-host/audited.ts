/**
 * A binding's value with what its call's audit row records beyond the
 * table's action: details such as a model's name or a count, and the target
 * when the binding learns it, such as the Thread an agent ran in. Core's
 * dispatcher writes the row (operations.ts) and answers the value.
 */
export class Audited<A> {
  constructor(
    readonly value: A,
    readonly detail?: Readonly<Record<string, unknown>>,
    readonly target?: string,
  ) {}
}

export const audited = <A>(
  value: A,
  row: {
    readonly detail?: Readonly<Record<string, unknown>>;
    readonly target?: string;
  } = {},
) => new Audited(value, row.detail, row.target);
