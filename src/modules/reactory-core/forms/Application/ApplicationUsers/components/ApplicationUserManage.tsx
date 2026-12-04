import Reactory from '@reactorynet/reactory-core';

/**
 * core.ApplicationUserManage@1.0.0
 *
 * Per-row "Manage" action for the Application Users grid. Opens the user's
 * profile in admin mode, where an administrator can edit the user's details
 * and the roles on each membership. The grid's own row actions are not
 * rendered per row and its "Edit User" action had no handler, so without this
 * an admin had no way to change another user's permissions.
 *
 * Authority is enforced by the server: membership role changes require
 * administrator rights over the membership's partner.
 */

interface ApplicationUserManageDependencies {
  React: Reactory.React;
  Material: Reactory.Client.Web.IMaterialModule;
  FullScreenModal: Reactory.Client.Components.FullScreenModal;
  UserProfile: React.ComponentType<any>;
}

interface ApplicationUserManageProps {
  reactory: Reactory.Client.IReactoryApi;
  userId?: string;
  firstName?: string;
  lastName?: string;
  email?: string;
  applicationId?: string;
}

const ApplicationUserManage = (props: ApplicationUserManageProps) => {
  const { reactory, userId, firstName, lastName, email, applicationId } = props;

  const { React, Material, FullScreenModal, UserProfile } = reactory.getComponents<ApplicationUserManageDependencies>([
    'react.React',
    'material-ui.Material',
    'core.FullScreenModal',
    'core.UserProfile@1.0.1',
  ]);

  const { MaterialCore, MaterialIcons } = Material;
  const { IconButton, Tooltip } = MaterialCore;
  const [open, setOpen] = React.useState(false);

  if (!userId) return null;

  const displayName = [firstName, lastName].filter(Boolean).join(' ') || email || 'user';
  const title = String(reactory.i18n.t('reactory.application.users.manage.title', {
    defaultValue: `Manage ${displayName}`,
    name: displayName,
  }));
  const tooltip = String(reactory.i18n.t('reactory.application.users.manage.tooltip', {
    defaultValue: 'Manage user and permissions',
  }));

  return (
    <>
      <Tooltip title={tooltip}>
        <IconButton
          size="small"
          aria-label={`Manage ${displayName}`}
          onClick={(event: React.MouseEvent) => {
            event.stopPropagation();
            setOpen(true);
          }}
        >
          <MaterialIcons.ManageAccounts fontSize="small" />
        </IconButton>
      </Tooltip>
      {FullScreenModal && open && (
        <FullScreenModal title={title} open={open} onClose={() => setOpen(false)}>
          {UserProfile ? (
            <UserProfile
              userId={userId}
              mode="admin"
              applicationId={applicationId}
              reactory={reactory}
              onProfileCancel={() => setOpen(false)}
            />
          ) : null}
        </FullScreenModal>
      )}
    </>
  );
};

const ComponentDefinition = {
  name: 'ApplicationUserManage',
  nameSpace: 'core',
  version: '1.0.0',
  component: ApplicationUserManage,
  roles: ['ADMIN'],
  tags: ['application', 'users', 'admin'],
};

const FQN = `${ComponentDefinition.nameSpace}.${ComponentDefinition.name}@${ComponentDefinition.version}`;

//@ts-ignore
if (window && window.reactory) {
  //@ts-ignore
  window.reactory.api.registerComponent(
    ComponentDefinition.nameSpace,
    ComponentDefinition.name,
    ComponentDefinition.version,
    ApplicationUserManage,
    [''],
    ComponentDefinition.roles,
    true,
    [],
    'widget'
  );
  //@ts-ignore
  window.reactory.api.amq.raiseReactoryPluginEvent('loaded', {
    fqn: FQN,
    componentFqn: FQN,
    component: ApplicationUserManage,
  });
}

export default ApplicationUserManage;
