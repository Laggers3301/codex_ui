import type { ProviderQuotaView } from "../shared/providerQuota";

// MiMo remains usable in the model menu; only its quota tab is hidden.
export function visibleProviderQuotas(items: ProviderQuotaView[]): ProviderQuotaView[] {
  // Ark quota no longer queries the official control plane and is retired from the UI.
  return items.filter(item => item.id !== "mimo" && item.id !== "ark").sort((a, b) =>
    Number(b.id === "ark") - Number(a.id === "ark") || a.id.localeCompare(b.id));
}
