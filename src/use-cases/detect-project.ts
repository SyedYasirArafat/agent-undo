import { recommendProfile } from '../domain/policies.ts';
import type { ConfigStorePort } from '../domain/ports.ts';
import type { ProfileRecommendation } from '../domain/types.ts';

export interface DetectProjectDeps {
  configStore: ConfigStorePort;
}

export async function detectProject(deps: DetectProjectDeps): Promise<ProfileRecommendation> {
  const signals = await deps.configStore.scanSignals();
  return recommendProfile(signals);
}
