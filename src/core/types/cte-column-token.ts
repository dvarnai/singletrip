export type CteColumnToken = {
  readonly __singletripCteToken: "scalar" | "set" | "poisoned";
  readonly stepId: string;
  readonly propertyPath: readonly string[];
  readonly toJSON: () => Readonly<Record<string, string>>;
};
