-- Builders: people and teams a tool is shared with who may also change the tool itself (read and
-- deploy its code, preview, publish and roll it back), as well as its records. Who it's shared
-- with, its data needs, archiving and restoring stay with its owner. Changing it also needs the
-- Builder role from policy.yaml (packages/access, canBuildTool). Never everyone: everyone_role
-- keeps to viewer and editor.
alter table tool_shares
  drop constraint tool_shares_role_check,
  add constraint tool_shares_role_check check (role in ('viewer', 'editor', 'builder'));
