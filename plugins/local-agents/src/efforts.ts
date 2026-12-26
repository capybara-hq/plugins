/** Only an omitted model list inherits the device choices. */
export function effortsFor(
  agent: { models: { id: string; efforts?: string[] }[]; efforts: string[] },
  model: string | undefined,
): string[] {
  return agent.models.find((m) => m.id === model)?.efforts ?? agent.efforts;
}
