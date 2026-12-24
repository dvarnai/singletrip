export type TextEditPatch = {
  readonly start: number;
  readonly end: number;
  readonly replacement: string;
  readonly lineMappings?: readonly (number | null)[];
};
