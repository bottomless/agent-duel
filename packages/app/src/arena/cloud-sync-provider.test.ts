import { describe, expect, it } from "vitest";
import { cloudSyncProviderLabel } from "./cloud-sync-provider";

describe("cloudSyncProviderLabel", () => {
  it("drops the account from a OneDrive sync root's name", () => {
    expect(cloudSyncProviderLabel("OneDrive - Personal")).toBe("OneDrive");
    expect(cloudSyncProviderLabel("OneDrive - Contoso Ltd")).toBe("OneDrive");
  });

  it("keeps another client's name as Windows gives it", () => {
    expect(cloudSyncProviderLabel("iCloud Drive")).toBe("iCloud Drive");
  });

  it("names nothing when the client registered no name", () => {
    expect(cloudSyncProviderLabel(null)).toBeNull();
    expect(cloudSyncProviderLabel("  ")).toBeNull();
  });
});
