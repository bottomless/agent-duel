/**
 * The sync client's name as the cloud sync callout says it, or null to say "a cloud-synced
 * folder". OneDrive registers one sync root per account and names each after it
 * (`OneDrive - Personal`, `OneDrive - Contoso`); the account adds nothing to the advice.
 */
export function cloudSyncProviderLabel(provider: string | null): string | null {
  const name = provider?.trim();
  if (!name) return null;
  if (/^OneDrive\b/i.test(name)) return "OneDrive";
  return name;
}
