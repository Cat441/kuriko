import type { RowRule } from "./rows.ts";

export type Role = "Admin" | "Builder" | "Viewer";
export type Access = "read" | "write";

export interface Grant {
  connector: string;
  resources: string[];
  access: Access;
  /** Fields returned masked for this group. */
  mask?: string[];
  /** Only the rows matching this (see rows.ts). Missing or null: every row. */
  rows?: RowRule | null;
}

export interface AccessGroup {
  id: string;
  /** Data domain and level, e.g. "data:finance:read". */
  name: string;
  /**
   * Identity-provider group identifiers that confer it, exactly as the IdP sends them
   * (Okta usually sends names, Entra usually sends object IDs).
   */
  idpGroups: string[];
  grants: Grant[];
}

/** Members of `idpGroup` get at least `role`. Anyone matching no rule is a Viewer. */
export interface RoleRule {
  idpGroup: string;
  role: Role;
}

/** Admin-configured policy, loaded from the database. */
export interface PolicyConfig {
  groups: readonly AccessGroup[];
  roleRules: readonly RoleRule[];
}

/** Verified claims from the identity provider. Never built from request input. */
export interface Claims {
  email: string;
  name: string;
  idpGroups: string[];
  /** Who signed the person in: kuriko-web's id for them (the token's `sub`), stable for as long as they're one person. */
  subject?: string;
  /** On a pass for opening a tool: the one tool it opens. */
  tool?: string;
}

export interface Principal {
  email: string;
  name: string;
  role: Role;
  groups: AccessGroup[];
  /** Their identity-provider groups, as it sent them at sign-in. */
  idpGroups: string[];
  /**
   * The teams they're in, for sharing: where Kuriko checks a team's members against the directory
   * (withTeams), its list as of the last check; otherwise their groups from sign-in. Unset: idpGroups.
   */
  teams?: string[];
}

/** One piece of data a tool declares it needs. */
export interface Need {
  connector: string;
  resource: string;
  access: Access;
}

export type Row = Record<string, unknown>;
