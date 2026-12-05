// Permissions follow login IDs, regardless of editable display names.
const memberCreators = new Set(["wxr", "gyj", "zqy", "llq", "jyh"]);

export function canCreateWebMember(userId: string): boolean {
  return memberCreators.has(userId);
}

export interface CreatedWebMember {
  username: string;
  displayName: string;
  initialPassword: string;
}

export interface ManagedWebMember {
  username: string;
  displayName: string | null;
  canDelete: boolean;
}
