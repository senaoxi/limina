/** A derived private field marks the original object without changing its
 * prototype or adding a copyable property. Only pass newly owned data. */
export class BrandTarget {
  constructor(value: object) {
    // eslint-disable-next-line no-constructor-return -- Derived fields must initialize on the original DTO or array.
    return value;
  }
}
