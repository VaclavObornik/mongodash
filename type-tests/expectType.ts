type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;

/** Compiles only when both types are identical, so an unresolved import that became `any` does not pass. */
export function expectType<Expected, Actual>(..._proof: Equal<Expected, Actual> extends true ? [] : [never]): void {}
