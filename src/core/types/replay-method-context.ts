// Avoid constraining an explicit `this` parameter through the context's access
// methods. These decorators only inspect the declaration kind and name.
export type ReplayMethodContext = Pick<ClassMethodDecoratorContext, "kind" | "name">;
