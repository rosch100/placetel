export function assertNever(value: never, context?: string): never {
  const detail = context ? `${context}: ` : "";
  throw new Error(`Unexpected variant (${detail}${JSON.stringify(value)})`);
}
