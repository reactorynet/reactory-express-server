import Reactory from "@reactorynet/reactory-core";
import { anonymousAccountSeeds, warnGeneratedAnonymousPassword } from '@reactory/server-core/authentication/password/anonymousAccounts';
import { ObjectId } from "mongodb";
import ApiError, {
  InsufficientPermissions,
  RecordNotFoundError,
  UserExistsError,
  UserValidationError,
} from "@reactory/server-core/exceptions";
import User from '@reactory/server-modules/reactory-core/models/User'
import Organigram from '@reactory/server-modules/reactory-core/models/Organigram';
import ReactoryClient from '@reactory/server-modules/reactory-core/models/ReactoryClient';
import Organization from '@reactory/server-modules/reactory-core/models/Organization';
import Region from '@reactory/server-modules/reactory-core/models/Region';
import Team from '@reactory/server-modules/reactory-core/models/Team';
import { trim, union, isNil, find } from "lodash";
import crypto from "crypto";
import { roles } from "@reactory/server-core/authentication/decorators";
import { service } from "@reactory/server-core/application/decorators/service";
import logger from "@reactory/server-core/logging";
import { strongRandom } from "@reactory/server-core/utils";
import { 
  clients,
} from '@reactory/server-core/data'
import Constants from '@reactory/server-core/constants';
import { validateUserLocale } from '@reactory/server-modules/reactory-core/utils/userLanguage';
import { assertCanAdministerPartner, assertCanGrantRoles, canAdministerPartner, isSystemAdministrator, PLATFORM_ROLES } from '@reactory/server-modules/reactory-core/utils/partnerAuthority';
import { seedOrganizationDemographics } from '@reactory/server-modules/reactory-core/services/demographics/seedOrganizationDemographics';
import fs from 'fs';
import path from 'path';

interface PeersState {
  [key: string]: Reactory.Models.IOrganigramDocument;
}

//simple hashmap
interface PeersFetchingState {
  [key: string]: string;
}

export interface CreateUserResult {
  organization?: Reactory.Models.IOrganizationDocument;
  user?: Reactory.Models.IUserDocument;
  errors: any[];
}


@service({
  id: 'core.UserService@1.0.0',
  nameSpace: 'core',
  name: 'UserService',
  version: '1.0.0',
  description: 'Service for managing Reactory users',
  dependencies: [
    { alias: 'searchService', id: 'core.ReactorySearchService@1.0.0' },
    { alias: 'modelRegistry', id: 'core.ReactoryModelRegistry@1.0.0' }
  ],
  serviceType: 'user'  
})
class UserService implements Reactory.Service.IReactoryUserService {
  name: string = "UserService";
  nameSpace: string = "core";
  version: string = "1.0.0";
  context: Reactory.Server.IReactoryContext;
  props: Reactory.Service.IReactoryServiceProps;

  peerState: PeersState;
  isFetchingDocument: PeersFetchingState;
  
  modelRegistry: Reactory.Service.TReactoryModelRegistryService
  searchService: Reactory.Service.ISearchService;

  constructor(
    props: Reactory.Service.IReactoryServiceProps,
    context: Reactory.Server.IReactoryContext
  ) {
    this.context = context;
    this.props = props;
    // contains any previously fetched documents using a key map
    this.peerState = {};
    // used to indicated whether or not we are fetching a document
    this.isFetchingDocument = {};
  }


  /**
   * Functions used to Create a new user for an organization and assign a default membership
   * @param user - the user object on which to base the user
   * @param password - password string for the user
   * @param organization - organization object
   * @param roles - string array of allowed roles
   * @param provider - login / avatar provider
   * @param partner - reactory client partner
   * @param businessUnit - business unit to assign to the user
   * @returns
   */
  async createUserForOrganization (
    user: Reactory.Models.IUserCreateParams,
    password: string,
    organization: Reactory.Models.IOrganizationDocument,
    roles: string[] = [],
    provider: string = "LOCAL",
    partner: Reactory.Models.IReactoryClientDocument,
    businessUnit: Reactory.Models.IBusinessUnitDocument
  ): Promise<CreateUserResult> {
    const { context } = this;
    this.assertCanCreateUserFor(partner);
    const result: CreateUserResult = { 
      errors: [], 
      organization: organization       
    };
    try {

      // const userModel = this.modelRegistry.getModel<typeof User>({
      //   name: "User",
      //   nameSpace: "core",
      // });
      const partnerToUse = partner;
      let foundUser: Reactory.Models.IUserDocument = await User.findOne(
        { email: user.email }
      ).then();
      context.info(
        `Using partner ${partnerToUse.name} to create user ${user.email} ${
          foundUser ? "EXISTING" : "NEW"
        }`
      );

      if (isNil(partnerToUse._id) === false) {
        if (isNil(foundUser) === true) {
          logger.info("User not found creating");
          foundUser = new User({
            ...user,
            username: user.username || user.email,
            createdAt: new Date(),
            updatedAt: new Date(),
          });
          await foundUser.setPassword(password);
          await foundUser.save().then();
        }

        if (!foundUser.memberships) {
          foundUser.memberships = [] as any;
        }

        const effectiveRoles = roles.length == 1 && roles[0].toUpperCase().indexOf("ANON") >= 0 ? roles : union(roles, ["USER"]);

        const membership: any = {
          // eslint-disable-line
          clientId: new ObjectId(partnerToUse._id), // eslint-disable-line no-underscore-dangle
          organizationId:
            organization && organization._id ? organization._id : null, // eslint-disable-line no-underscore-dangle
          businessUnitId:
            businessUnit && businessUnit._id ? businessUnit._id : null, // eslint-disable-line no-underscore-dangle
          provider,
          enabled: true,
          roles: effectiveRoles,
        };

        const syncMembership = (mTarget: any) => {
          const targetClientIdStr = mTarget.clientId ? mTarget.clientId.toString() : null;
          const targetOrgIdStr = mTarget.organizationId ? mTarget.organizationId.toString() : null;
          const targetBuIdStr = mTarget.businessUnitId ? mTarget.businessUnitId.toString() : null;

          const existingIndex = foundUser.memberships.findIndex((m: any) => {
            const mClientIdStr = m.clientId ? m.clientId.toString() : null;
            const mOrgIdStr = m.organizationId ? m.organizationId.toString() : null;
            const mBuIdStr = m.businessUnitId ? m.businessUnitId.toString() : null;
            return mClientIdStr === targetClientIdStr && mOrgIdStr === targetOrgIdStr && mBuIdStr === targetBuIdStr;
          });

          if (existingIndex >= 0) {
            const existing = foundUser.memberships[existingIndex];
            existing.roles = union(existing.roles || [], mTarget.roles);
            existing.enabled = true;
          } else {
            foundUser.memberships.push(mTarget);
          }
        };

        syncMembership(membership);

        if (membership.organizationId) {
          syncMembership({
            clientId: membership.clientId,
            organizationId: membership.organizationId,
            businessUnitId: null,
            provider: membership.provider,
            enabled: membership.enabled,
            roles: membership.roles,
          });
        }

        syncMembership({
          clientId: membership.clientId,
          organizationId: null,
          businessUnitId: null,
          provider: membership.provider,
          enabled: membership.enabled,
          roles: membership.roles,
        });

        // Membership roles are NOT copied onto the user document any more. The
        // document-level `roles` array used to be the union of every partner's
        // roles, and `User.hasRole` / ApiStatus trusted it for every partner, so
        // an ADMIN grant in one partner became ADMIN everywhere. Memberships are
        // the authority; the document keeps only what it already holds (platform
        // roles, legacy accounts). Role filters query `memberships.roles`.
        if (!Array.isArray(foundUser.roles)) {
          foundUser.roles = [] as any;
        }

        foundUser.markModified('memberships');
        result.user = await foundUser.save().then();

        await User.updateOne(
          { _id: foundUser._id },
          {
            $set: {
              memberships: foundUser.memberships,
              roles: foundUser.roles,
            }
          }
        );

        return result;
      }
      throw new ApiError("Partner Is Required For User Creation");
    } catch (createError) {
      console.error("Created error occured", createError);
      result.errors.push(createError.message);
      return result;
    }
  }

  @roles(["ORG-ADMIN::${arguments[2].id}", "USER::${arguments[0].id}"])
  async setUserPeers(
    user: Reactory.Models.IUserDocument,
    peers: any,
    organization: Reactory.Models.IOrganizationDocument,
    allowEdit: boolean,
    confirmedAt?: Date
  ): Promise<Reactory.Models.IOrganigramDocument> {
    throw new Error("Method not implemented.");
  }

  /**
   * Whether the caller may read a user's peers (organigram) in an organization:
   * the user themselves, a system administrator, or an administrator of a
   * partner through which the user is a member of that organization.
   */
  private async canViewUserPeers(
    id: string | ObjectId,
    organizationId: string | ObjectId,
  ): Promise<boolean> {
    const caller = this.context.user;
    if (!caller) return false;
    if (String(caller._id) === String(id)) return true;
    if (isSystemAdministrator(caller)) return true;
    const target = await User.findById(id).exec();
    const partners = (target?.memberships || [])
      .filter((m) => m && m.organizationId && String(m.organizationId) === String(organizationId))
      .map((m) => m.clientId)
      .filter(Boolean);
    return partners.some((partnerId) => canAdministerPartner(caller, partnerId));
  }

  // Authority is checked in the body: the former @roles templates
  // ("ORG-ADMIN::${arguments[2].id}", "USER::${arguments[0].id}") never
  // rendered to "true", so every caller, the user included, was refused.
  async getUserPeers(
    id: string | ObjectId,
    organization_id: string | ObjectId
  ): Promise<Reactory.Models.IOrganigramDocument> {
    if (id === null) return null;
    if (organization_id === null) return null;
    if (!(await this.canViewUserPeers(id, organization_id))) {
      throw new InsufficientPermissions(
        `User [${this.context.user?._id?.toString() ?? 'anonymous'}] may not view the peers of user [${String(id)}]`,
      );
    }

    const key = `${id}::${organization_id}`;

    if (this.peerState[key]) {
      this.context.log(
        `Found organigram data in service state: ${this.context.colors.green(
          key
        )} ✅`
      );
      return this.peerState[key];
    }

    this.context.log(
      `Organigram document not found fetching: ${this.context.colors.green(
        key
      )} ☎`
    );
    this.isFetchingDocument[key] = "fetching";

    const query = {
      user: new ObjectId(id),
      organization: new ObjectId(organization_id),
    };

    const organigram: Reactory.Models.IOrganigramDocument =
      await Organigram.findOne(query).then();

    if (!this.peerState[key]) {
      this.peerState[key] = organigram;
      this.isFetchingDocument[key] = "fetched";
    }

    return this.peerState[key];
  }

  
  /**
   * Sets the peers for a user after they have been validate.
   * @param { User } user
   * @param { Array<*>} peers
   * @param { Organization } organization
   */
  @roles(["ORG-ADMIN::${arguments[2].id}", "USER::${arguments[0].id}"])
  async setPeersForUser(
    user: Reactory.Models.IUserDocument,
    peers: any,
    organization: Reactory.Models.IOrganizationDocument,
    allowEdit: boolean = true,
    confirmedAt: Date = new Date()
  ): Promise<Reactory.Models.IOrganigramDocument> {
    // eslint-disable-line max-len
    return Organigram.findOne({
      user: user._id,
      organization: organization._id,
    }).then((organigram) => {
      if (isNil(organigram) === true) {
        return new Organigram({
          user: user._id,
          organization: organization._id,
          peers,
          updatedAt: new Date(),
          createdAt: new Date(),
          allowEdit,
          confirmedAt,
        })
          .save()
          .then();
      } else {
        organigram.peers = peers;
        organigram.updatedAt = new Date();
        organigram.confirmedAt = confirmedAt;
        organigram.allowEdit = allowEdit;
        return organigram.save().then();
      }
    });
  }

  @roles(["ORG-ADMIN::${arguments[1]}", "USER::${arguments[0]}"])
  async setUserDemographics(
    userId: string,
    organisationId: string,
    membershipId?: string,
    dob?: Date,
    businessUnit?: string,
    gender?: string,
    operationalGroup?: string,
    position?: string,
    race?: string,
    region?: string,
    team?: string
  ): Promise<Reactory.Models.IUserDemographicDocument> {
    const context = this.context;
    context.log(`Update Demographics start`, {
      userId,
      organisationId,
      membershipId,
      dob,
      businessUnit,
      gender,
      operationalGroup,
      position,
      region,
      race,
      team,
    });

    if (ObjectId.isValid(userId) === false)
      throw new ApiError("Bad user id - check format");
    if (ObjectId.isValid(organisationId) === false)
      throw new ApiError("Bad org id - check format");

    const organization = await Organization.findById(organisationId).then();

    if (organization === null)
      throw new RecordNotFoundError(`Organization ${organisationId} not found`);

    const user = await User.findById(new ObjectId(userId as string)).then();

    if (!user) throw new RecordNotFoundError(`User not found`);
    if (dob) user.dateOfBirth = dob;

    // TODO: Werner - 2021-09-29 - Refactor this to use the Demographic model
    context.log(
      `MoresUpdateUserDemographic >>  Processing User Demographics ${user.email}`,
      {
        dob,
        businessUnit,
        gender,
        operationalGroup,
        position,
        region,
        race,
        team,
      },
      "debug",
      "Mores.UserResolver"
    );

    // sanity check
    //@ts-ignore
    if (user.memberships === null || user.memberships === undefined)
      user.memberships = [];

    let $business_unit: Reactory.Models.IBusinessUnitDocument = null;

    //make sure it is a string and has a length - process the business unit
    if (trim(businessUnit).length > 0) {
      //check if it is an id
      if (ObjectId.isValid(businessUnit) === true) {
        $business_unit = await BusinessUnit.findById(businessUnit).then();
      }
    }
    let $membership: Reactory.Models.IMembershipDocument;

    //check if we have a role within the org
    if ($business_unit) {
      if (
        user.hasRole(
          context.partner._id.toString(),
          "USER",
          organization._id,
          $business_unit._id
        ) === false
      ) {
        if (
          user.hasRole(
            context.partner._id.toString(),
            "USER",
            organization._id
          ) === true
        ) {
          //update this membership and link the person the business unit.
          $membership = user.getMembership(
            context.partner._id.toString(),
            organization._id
          );
          $membership.businessUnitId = $business_unit._id;
          await user.updateMembership($membership);
        }
      } else {
        $membership = user.getMembership(
          context.partner._id,
          organization._id,
          $business_unit._id
        );
      }
    } else {
      if (
        user.hasRole(
          context.partner._id.toString(),
          "USER",
          organization._id
        ) === true
      ) {
        //update this membership and link the person the business unit.
        $membership = user.getMembership(
          context.partner._id.toString(),
          organization._id
        );
      }
    }

    if ($membership === null) {
      //use the addRole interface to add the user role
      const $memberships = await user
        .addRole(
          context.partner._id.toString(),
          "USER",
          organization._id,
          $business_unit && $business_unit._id
            ? $business_unit._id.toString()
            : null
        )
        .then();
      $membership = user.getMembership(
        context.partner._id,
        organization._id,
        $business_unit && $business_unit._id ? $business_unit._id : null
      );

      if (
        $memberships.length === 0 ||
        $membership === null ||
        $membership === undefined
      ) {
        //sanity check
        context.log(
          `WARNING: membership should have a length of at least 1`,
          {},
          "warning",
          "Mores.UserResolver"
        );
        throw new ApiError(
          "User should have memberships, something went wrong"
        );
      }
    }

    let $membership_id = $membership._id;

    let $gender: Reactory.Models.IDemographicDocument = null;
    let $race: Reactory.Models.IDemographicDocument = null;
    let $position: Reactory.Models.IDemographicDocument = null;
    let $operationalGroup: Reactory.Models.IDemographicDocument = null;
    let $region: Reactory.Models.IRegionDocument = null;
    let $team: Reactory.Models.ITeamDocument = null;

    //set them if have 'em bois 🚬
    if (trim(gender).length > 0) {
      //check if it is an id
      if (ObjectId.isValid(gender) === true) {
        $gender = await Demographic.findById(gender).then();
      }
    }

    if (trim(race).length > 0) {
      //check if it is an id
      if (ObjectId.isValid(race) === true) {
        $race = await Demographic.findById(race).then();
      }
    }

    if (trim(position).length > 0) {
      //check if it is an id
      if (ObjectId.isValid(position) === true) {
        $position = await Demographic.findById(position).then();
      }
    }
    // if (position && position.length > 0) {
    //   $position = find(all_demographics, { type: 'position', key: position.toLowerCase() });
    // }

    if (trim(operationalGroup).length > 0) {
      //check if it is an id
      if (ObjectId.isValid(position) === true) {
        $operationalGroup = await Demographic.findById(operationalGroup).then();
      }
    }

    if (trim(region).length > 0) {
      //check if it is an id
      if (ObjectId.isValid(region) === true) {
        $region = await Region.findById(region).then();
      }
    }

    if (trim(team).length > 0) {
      //check if it is an id
      if (ObjectId.isValid(team) === true) {
        $team = await Team.findById(team).then();
      }
    }

    try {
      const query = { user: user._id, organization: organization._id };

      let doc = await UserDemographic.findOne(query).then();
      if (doc === null || doc === undefined) {
        context.log(
          `User does not have document matching params, creatintg a new entry for user ${user.email}`,
          {},
          "debug",
          "Mores.UserResolver"
        );
        doc = new UserDemographic({
          membership: $membership_id,
          organization: organization._id,
          user: user._id,
          gender: $gender && $gender._id ? $gender._id : null,
          race: $race && $race._id ? $race._id : null,
          position: $position && $position._id ? $position._id : null,
          operationalGroup:
            $operationalGroup && $operationalGroup._id
              ? $operationalGroup._id
              : null,
          region: $region && $region._id ? $region._id : null,
          businessUnit:
            $business_unit && $business_unit._id ? $business_unit._id : null,
          team: $team && $team._id ? $team._id : null,
        });
      } else {
        context.log(
          `User document found updating user demographics for user ${user.email}`,
          {},
          "debug",
          "Mores.UserResolver"
        );
        doc.gender = $gender && $gender._id ? $gender._id : null;
        doc.race = $race && $race._id ? $race._id : null;
        doc.position = $position && $position._id ? $position._id : null;
        doc.operationalGroup =
          $operationalGroup && $operationalGroup._id
            ? $operationalGroup._id
            : null;
        doc.region = $region && $region._id ? $region._id : null;
        doc.businessUnit =
          $business_unit && $business_unit._id ? $business_unit._id : null;
        doc.team = $team && $team._id ? $team._id : null;
      }

      await user.save().then();
      await doc.save().then();
      return doc;
    } catch (error) {
      throw new ApiError(`User demographic not saved due to ${error}`);
    }
  }

  /**
   * Creates
   * @param userInput
   * @param organization
   */
  async createUser(
    userInput: Reactory.Models.IUserCreateParams,
    organization?: Reactory.Models.IOrganizationDocument,
    businessUnit?: Reactory.Models.IBusinessUnitDocument,
    teams?: Reactory.Models.ITeamDocument[],
    partner?: Reactory.Models.IReactoryClientDocument,
  ): Promise<Reactory.Models.IUserDocument> {
    const result = await this.createUserForOrganization(
      userInput,
      userInput?.password ? userInput.password : crypto.randomBytes(16).toString("hex"),
      organization,
      userInput?.roles ? userInput.roles : ["USER"],
      "LOCAL",
      partner || this.context.partner,
      businessUnit
    );

    // if the user was added successfully,
    if (businessUnit && businessUnit._id && result.user) { 
      if (!businessUnit.members) { 
        businessUnit.members = [];
      }
      // add the user to business unit 
      // check if the business unit already has the user member
      const hasMember = businessUnit.members.includes(result.user._id);
      if (!hasMember) {
        businessUnit.members.push(result.user._id);
        await businessUnit.save();
      }
    }

    if (teams && teams.length > 0 && result.user) {
      // add the user to the teams
      for (const team of teams) {
        if (!team.members) {
          team.members = [];
        }
        team.members.push(result.user._id);
        await team.save();

        if (!result.user.teamMemberships) {
          result.user.teamMemberships = [];
        }

        // check if the user is already a member of the team
        const hasMembership = result.user.teamMemberships.includes(team._id);
        if (!hasMembership) {
          result.user.teamMemberships.push(team._id);
          await result.user.save();
        }
      }
    }

    return result.user || null;
  }

  async updateUser(
    userInput: Reactory.Models.IUser
  ): Promise<Reactory.Models.IUserDocument> {
    // load the user by id
    const user = await this.findUserById(userInput.id);
    if (!user) {
      throw new RecordNotFoundError(`User with id ${userInput.id} not found`);
    }
    // update the user properties
    user.firstName = userInput.firstName || user.firstName;
    user.lastName = userInput.lastName || user.lastName;
    user.email = userInput.email || user.email;
    user.username = userInput.username || user.username;
    user.active = userInput.active !== undefined ? userInput.active : user.active;
    user.dateOfBirth = userInput.dateOfBirth || user.dateOfBirth;
    user.mobileNumber = userInput.mobileNumber || user.mobileNumber;
    user.avatar = userInput.avatar || user.avatar;

    // Localisation preferences.
    //
    // The locale is validated against the shipped languages: storing an
    // arbitrary tag would pin the account to a locale with no bundles and the
    // user would silently be back in English on every device. A rejected value
    // throws rather than being ignored, so a caller cannot believe the choice
    // was saved when it was not. The remaining fields are presentation
    // preferences and are copied as given.
    if (userInput.il8n && typeof userInput.il8n === 'object') {
      const requestedLocale = (userInput.il8n as any).locale;
      const locale = requestedLocale === undefined ? undefined : validateUserLocale(requestedLocale);

      if (requestedLocale !== undefined && locale === null) {
        throw new ApiError(`Unsupported language "${requestedLocale}"`);
      }

      (user as any).il8n = {
        ...((user as any).il8n || {}),
        ...(locale ? { locale } : {}),
        ...((userInput.il8n as any).dateFormat !== undefined ? { dateFormat: (userInput.il8n as any).dateFormat } : {}),
        ...((userInput.il8n as any).timeFormat !== undefined ? { timeFormat: (userInput.il8n as any).timeFormat } : {}),
        ...((userInput.il8n as any).dateTimeFormat !== undefined ? { dateTimeFormat: (userInput.il8n as any).dateTimeFormat } : {}),
      };
    }

    if (userInput.avatar && !/^https?:\/\//.test(userInput.avatar) && !/^data:image\//.test(userInput.avatar)) {
      throw new ApiError("Invalid avatar URL or base64 string");
    }

    // if the avatar is a base64 string save it as a file
    // for the user profile
    if (userInput.avatar && /^data:image\//.test(userInput.avatar)) {
      const base64Data = userInput.avatar.replace(/^data:image\/\w+;base64,/, "");
      const buffer = Buffer.from(base64Data, "base64");
      const fileName = `${user._id.toString()}.png`;
      const filePath = path.join(Constants.env.APP_DATA_ROOT, 'profiles', userInput.id, fileName);
      
      // save the file to the CDN
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, buffer);
      user.avatar = fileName; // save the file path to the user
    }

    // save the user
    try {
      const updatedUser = await user.save();
      this.context.log(`User ${user.email} updated successfully`, {}, 'info');
      return updatedUser;
    } catch (error) {
      this.context.error(`Error updating user ${user.email}: ${error.message}`, {}, 'error');
      throw new ApiError(`Error updating user: ${error.message}`);
    }
  }

  async findUserWithEmail(
    email: string
  ): Promise<Reactory.Models.IUserDocument> {
    return User.findOne({ email });
  }

  async findUserById(
    id: string | ObjectId
  ): Promise<Reactory.Models.IUserDocument> {
    return User.findById(new ObjectId(id));
  }

  async onStartup(): Promise<any> {    
    return Promise.resolve(true);
  }

  async removeUserMembership(
    userId: string | ObjectId,
    membershipId: string | ObjectId
  ): Promise<Reactory.Models.CoreSimpleResponse> {
    try {
      if (!userId || !membershipId) {
        throw new ApiError("Invalid user or membership id");
      }

      const user: Reactory.Models.IUserDocument = await User.findById(userId);
      if (!user) {
        throw new ApiError("User not found");
      }

      // Only an administrator of the membership's own partner (or a system
      // administrator) may remove it, however this method is reached.
      const membership: any = Array.isArray(user.memberships)
        ? (user.memberships as any[]).find((m: any) => String(m?._id ?? '') === String(membershipId))
        : null;
      if (!membership) {
        throw new ApiError("Membership not found");
      }
      assertCanAdministerPartner(this.context, membership.clientId);

      user.memberships.remove(membershipId);
      await user.save();

      return {
        success: true,
        message: "Membership removed",
      };
    } catch (err) {
      if (err instanceof InsufficientPermissions) throw err;
      return {
        success: false,
        message: err.message,
      };
    }
  }

  /**
   * Replaces the roles on one of a user's memberships.
   *
   * Authority is checked against the membership's own partner, as for
   * removeUserMembership. Only a system administrator may add or remove a
   * platform role (SYSADMIN, SYSTEM): a partner admin could otherwise mint or
   * strip platform authority through a membership.
   */
  async setMembershipRoles(
    userId: string | ObjectId,
    membershipId: string | ObjectId,
    roles: string[]
  ): Promise<Reactory.Models.CoreSimpleResponse> {
    try {
      if (!userId || !membershipId) {
        throw new ApiError("Invalid user or membership id");
      }
      const nextRoles = Array.from(new Set(
        (Array.isArray(roles) ? roles : [])
          .filter((role): role is string => typeof role === 'string')
          .map((role) => role.trim())
          .filter((role) => role.length > 0)
      ));
      if (nextRoles.length === 0) {
        throw new ApiError("A membership needs at least one role. Remove the membership instead.");
      }

      const user: Reactory.Models.IUserDocument = await User.findById(userId);
      if (!user) {
        throw new ApiError("User not found");
      }
      const membership: any = Array.isArray(user.memberships)
        ? (user.memberships as any[]).find((m: any) => String(m?._id ?? '') === String(membershipId))
        : null;
      if (!membership) {
        throw new ApiError("Membership not found");
      }

      assertCanAdministerPartner(this.context, membership.clientId);
      const currentRoles: string[] = Array.isArray(membership.roles) ? membership.roles : [];
      assertCanGrantRoles(this.context, nextRoles.filter((role) => !currentRoles.includes(role)));
      const revokedPlatformRoles = currentRoles.filter(
        (role) => PLATFORM_ROLES.includes(role) && !nextRoles.includes(role)
      );
      if (revokedPlatformRoles.length > 0 && !isSystemAdministrator(this.context?.user)) {
        throw new InsufficientPermissions(
          `Only a system administrator may remove [${revokedPlatformRoles.join(', ')}]`,
          { roles: revokedPlatformRoles },
        );
      }

      membership.roles = nextRoles;
      user.markModified?.("memberships");
      await user.save();

      return {
        success: true,
        message: "Roles updated",
        payload: { id: String(membership._id), roles: nextRoles },
      } as Reactory.Models.CoreSimpleResponse;
    } catch (err) {
      if (err instanceof InsufficientPermissions) throw err;
      return {
        success: false,
        message: err.message,
      };
    }
  }

  /**
   * Who may create a user (or add a membership to an existing one) in
   * `partner`. This replaces `@roles(["SYSTEM", "ADMIN", ...])`, which checked
   * the partner the request arrived on, so it rejected an administrator of the
   * target partner, and its `ORG-ADMIN::${...}` entries never evaluated to
   * "true". Allowed: the system user, a system administrator or an
   * administrator of `partner`, and (as before) an ADMIN of the request's
   * partner when that is the target partner.
   */
  private assertCanCreateUserFor(partner: Reactory.Models.IReactoryClientDocument): void {
    const { context } = this;
    const targetId = String(partner?._id ?? context?.partner?._id ?? '');
    const isRequestPartner = targetId.length > 0 && targetId === String(context?.partner?._id ?? '');
    if (context?.hasRole?.('SYSTEM') === true) return;
    if (canAdministerPartner(context?.user, targetId)) return;
    if (isRequestPartner && context?.hasRole?.('ADMIN') === true) return;
    throw new InsufficientPermissions(
      `User [${context?.user?._id?.toString() ?? 'anonymous'}] may not create users for partner [${targetId}]`,
      { partnerId: targetId },
    );
  }

  getExecutionContext(): Reactory.Server.IReactoryContext {
    return this.context;
  }
  setExecutionContext(
    executionContext: Reactory.Server.IReactoryContext
  ): boolean {
    this.context = executionContext;
    return true;
  }

  async initializeSystemUser(): Promise<Reactory.Models.IUserDocument>{
    const { 
      REACTORY_APPLICATION_EMAIL = 'system@localhost',
      REACTORY_APPLICATION_PASSWORD = strongRandom(16),
    } = process.env;

    const { context } = this;
  
    if (!REACTORY_APPLICATION_EMAIL || !REACTORY_APPLICATION_PASSWORD) {
      context.error('[ConfigurationError] System user email or password not set. Cannot continue system user initialization.'
        + 'Please check REACTORY_APPLICATION_EMAIL and REACTORY_APPLICATION_PASSWORD configuration values');
      throw new RecordNotFoundError('System user email or password not set. Cannot continue system user initialization.');
    }
    
    const { log } = context;
  
    const reactoryConfig = find(clients, { key: 'reactory' });
    if(!reactoryConfig) {
      log(`[ClientConfigurationError] Reactory client configuration not found. Cannot continue system user initialization.`);
      throw new RecordNotFoundError('Reactory client configuration not found. Cannot continue system user initialization.');
    }
  
    let reactoryClient = await ReactoryClient.findOne({ key: 'reactory' }).exec();
    if(isNil(reactoryClient) === true) { 
      // @ts-ignore
      reactoryClient = await ReactoryClient.upsertFromConfig(reactoryConfig);
      if(isNil(reactoryClient)) {
        log(`[ClientConfigurationError] Reactory client configuration not found. Cannot continue system user initialization.`);
        process.exit(1);
      }
    }
  
    log(`Initializing system user ${REACTORY_APPLICATION_EMAIL}...`, {}, 'info');
  
    //@ts-ignore
    let user: Reactory.Models.IUserDocument = await User.findOne({ email: REACTORY_APPLICATION_EMAIL }).exec();
  
    if(user) {
      log('Initial user already exists', {}, 'warning');
      user.memberships = user.memberships || [];
      if (!user.hasRole(reactoryClient._id.toString(), 'SYSTEM')) {
        await user.addRole(reactoryClient._id.toString(), 'SYSTEM');
        await user.save();
      }
    } else {
      //@ts-ignore
      user = new User({
        email: REACTORY_APPLICATION_EMAIL,
        password: "",
        firstName: 'Reactory',
        lastName: 'System',
        memberships: [],
        username: 'reactory',
        salt: strongRandom(16),
        createdAt: new Date(),
        updatedAt: new Date(),
        active: true,
        dateOfBirth: new Date(),
      });
    
      await user.setPassword(REACTORY_APPLICATION_PASSWORD);
      await user.addRole(reactoryClient._id.toString(),'SYSTEM');
      await user.save();
      log(`System user initialized successfully`, {}, 'info');
    }

    // Automatically seed anonymous users required by client boot
    const anonUsers = anonymousAccountSeeds();

    for (const anonData of anonUsers) {
      //@ts-ignore
      let anonUser: Reactory.Models.IUserDocument = await User.findOne({ email: anonData.email }).exec();
      if (!anonUser) {
        //@ts-ignore
        anonUser = new User({
          email: anonData.email,
          password: "",
          firstName: anonData.firstName,
          lastName: anonData.lastName,
          username: anonData.username,
          salt: strongRandom(16),
          createdAt: new Date(),
          updatedAt: new Date(),
          active: true,
          dateOfBirth: new Date(),
          memberships: [{
            clientId: reactoryClient._id,
            roles: ['ANON'],
            enabled: true,
            provider: 'LOCAL',
          }],
        });
        await anonUser.setPassword(anonData.password);
        warnGeneratedAnonymousPassword(anonData, reactoryClient.key);
        await anonUser.save();
        log(`Seeded anonymous user ${anonData.email} with ANON role on ${reactoryClient.key}`, {}, 'info');
      } else {
        if (!anonUser.hasRole(reactoryClient._id.toString(), 'ANON')) {
          await anonUser.addRole(reactoryClient._id.toString(), 'ANON');
          await anonUser.save();
          log(`Ensured ANON role on ${reactoryClient.key} for ${anonData.email}`, {}, 'info');
        }
      }
    }

    return user;
  }

  // List all users
  async listAllUsers(): Promise<Reactory.Models.IUserDocument[]> {
    return (await User.find({}).exec()) as unknown as Reactory.Models.IUserDocument[];
  }

  /**
   * Get users by client membership
   * Returns users who have an active membership for the specified ReactoryClient
   * @param clientId - The ReactoryClient ID to filter users by
   * @param paging - Optional paging parameters
   * @param filter - Optional filter parameters (searchString, roles, includeDeleted, etc.)
   * @returns UserList with paging info and users array
   */
  async getUsersByClientMembership(
    clientId: string,
    paging?: { page?: number; pageSize?: number },
    filter?: {
      searchString?: string;
      roles?: string[];
      includeDeleted?: boolean;
    }
  ): Promise<{
    paging: Reactory.Models.IPagingResult;
    users: Reactory.Models.IUserDocument[];
    totalUsers: number;
  }> {
    try {
      const { ObjectId } = require('mongodb');
      const page = paging?.page || 1;
      const pageSize = paging?.pageSize || 10;
      const skip = (page - 1) * pageSize;

      // Convert clientId to ObjectId if it's a string
      const clientObjectId = typeof clientId === 'string' ? new ObjectId(clientId) : clientId;

      // Build the base query - users with membership to the specified client
      const query: Record<string, any> = {
        'memberships.clientId': clientObjectId,
      };

      // Apply deleted filter (default: exclude deleted users)
      if (filter?.includeDeleted !== true) {
        query.deleted = { $ne: true };
      }

      // Apply search string filter (matches firstName, lastName, or email)
      if (filter?.searchString && filter.searchString.trim().length > 0) {
        const searchRegex = { $regex: filter.searchString.trim(), $options: 'i' };
        query.$or = [
          { firstName: searchRegex },
          { lastName: searchRegex },
          { email: searchRegex },
        ];
      }

      // Apply roles filter
      if (filter?.roles && filter.roles.length > 0) {
        query['memberships.roles'] = { $in: filter.roles };
      }

      // Get total count for paging
      const totalUsers = await User.countDocuments(query);

      // Get paginated users
      const users = await User.find(query)
        .limit(pageSize)
        .skip(skip)
        .sort({ lastName: 1, firstName: 1 })
        .exec() as unknown as Reactory.Models.IUserDocument[];

      // Filter memberships to only include those for the requested client.
      // A membership without a clientId (legacy or partially written data)
      // belongs to no client; skip it rather than failing the whole list.
      const requestedClientId = clientObjectId.toString();
      users.forEach(user => {
        if (user.memberships) {
          user.memberships = user.memberships.filter(membership =>
            membership?.clientId?.toString() === requestedClientId
          );
        }
      });

      // Calculate paging metadata
      const totalPages = Math.ceil(totalUsers / pageSize);
      const hasNext = page < totalPages;

      return {
        paging: {
          page,
          pageSize,
          total: totalUsers,
          hasNext,
        },
        users,
        totalUsers,
      };
    } catch (error) {
      this.context.error(`Error fetching users by client membership: ${error.message}`, { clientId, error }, 'error');
      throw new ApiError(`Error fetching users by client membership: ${error.message}`, error);
    }
  }

  // Search users by email (regex) and sort
  async searchUser(search: string, sort: string = 'email', limit?: number, offset?: number): Promise<Reactory.Models.IUserDocument[]> {
    return (await User.find({ email: { $regex: search, $options: 'i' } })
      .sort(`-${sort}`)
      .limit(limit || 10)
      .skip(offset || 0)
      .exec()) as unknown as Reactory.Models.IUserDocument[];
  }


  async searchMongo(request: Reactory.Service.UserSearchRequest): Promise<Reactory.Service.UserSearchResults> {
    
    try {
      const { search, sortBy, sortOrder, limit, offset, fields } = request || {};

      // A $regex filter must never receive an undefined or empty value: MongoDB
      // rejects it with "$regex has to be a string", which surfaced to the client
      // as ReactoryUserQueryFailed and rendered as "No users found" in the
      // support ticket assign dialogs whenever they listed users without a
      // search term (browsing by role filter rather than by query).
      const searchTerm = typeof search === 'string' ? search.trim() : '';
      const query: Record<string, any> = {};

      if (searchTerm.length > 0) {
        // Escape regex metacharacters so a term such as "(" cannot produce an
        // invalid pattern and break the query.
        const escaped = searchTerm.replace(/[.*+?^${}()|[\]\\]/g, (m) => `\\${m}`);
        const regex = { $regex: escaped, $options: 'i' };
        // Search the caller supplied fields (defaults to name + email) so the
        // assign dialogs honour their "search by name or email" affordance.
        const searchable =
          Array.isArray(fields) && fields.length > 0
            ? fields
            : ['firstName', 'lastName', 'email'];
        query.$or = searchable.map((field) => ({ [field]: regex }));
      }

      const users = await User.find(query)
        .sort(`-${sortBy}`)
        .limit(limit || 10)
        .skip(offset || 0)
        .exec();
  
      return {
        total: await User.countDocuments(query),
        users: users as unknown as Reactory.Models.IUserDocument[],
        limit: limit || 10,
        offset: offset || 0,
        sortBy: sortBy || 'lastName, firstName',
        sortOrder: sortOrder || 'asc',
        fields: fields || ['firstName', 'lastName', 'email'],
        provider: 'mongo',
        providerOptions: {},
      };

    } catch (error) {
      this.context.error(`Error searching users: ${error.message}`, {}, 'error');
      throw new ApiError(`Error searching users: ${error.message}`, error);
    }
  }

  async searchFullText(request: Reactory.Service.UserSearchRequest): Promise<Reactory.Service.UserSearchResults> {
    
    try {
      const searchResults: Reactory.Service.ISearchResults<Partial<Reactory.Models.IUserDocument>> = await this.searchService.search<Partial<Reactory.Models.IUserDocument>>('users', request.search, request.fields, request.limit, request.offset);
      return {
          total: searchResults.total,
          users: searchResults.results as unknown as Reactory.Models.IUserDocument[],
          limit: searchResults.limit,
          offset: searchResults.offset,
          sortBy: request.sortBy || 'lastName, firstName',
          sortOrder: request.sortOrder || 'asc',
          fields: request.fields || ['firstName', 'lastName', 'email'],
          provider: 'fulltext',
          providerOptions: request.providerOptions || {},
        };
    } catch (error) {
      this.context.error(`Error searching users: ${error.message}`, {}, 'error');
      throw new ApiError(`Error searching users: ${error.message}`, error);
    }
  }

  async search(request: Reactory.Service.UserSearchRequest): Promise<Reactory.Service.UserSearchResults> {

    const {       
      provider = 'mongo',     
    } = request || {};

    let result: Reactory.Service.UserSearchResults = {
      total: 0,
      users: [],
      limit: request.limit || 10,
      offset: request.offset || 0,
      sortBy: request.sortBy || 'lastName, firstName',
      sortOrder: request.sortOrder || 'asc',
      fields: request.fields || ['firstName', 'lastName', 'email'],
      provider: provider,
      providerOptions: request.providerOptions || {},
    };

    switch (provider) {
      case 'fulltext':
        result = await this.searchFullText(request);
        break;      
      case 'mongo':
      default:
        result = await this.searchMongo(request);
    }

    return result;
  }

  // Find organization by ID
  async findOrganizationById(organizationId: string): Promise<Reactory.Models.IOrganizationDocument> {
    return (await Organization.findById(organizationId).exec()) as unknown as Reactory.Models.IOrganizationDocument;
  }

  // Update user profile
  async updateUserProfile(id: string, profileData: any): Promise<Reactory.Models.IUserDocument> {
    return (await User.findByIdAndUpdate(id, profileData, { new: true }).exec()) as unknown as Reactory.Models.IUserDocument;
  }

  /**
   * Set a user's password.
   *
   * `authToken` is accepted for call-site compatibility but is NOT consulted;
   * it never was. Authorisation belongs to the caller: the GraphQL mutation
   * requires an authenticated user, and `POST /useraccount/reset-password`
   * requires a purpose-scoped reset token which it verifies before calling here.
   *
   * `options.clearSessions` exists for the reset path. A password reset is a
   * recovery action, so every existing session for the account must die —
   * otherwise an attacker holding a live token keeps access after the victim
   * recovers the account, which defeats the entire flow.
   */
  async setUserPassword(
    userId: string,
    password: string,
    authToken?: string,
    options: { clearSessions?: boolean } = {},
  ): Promise<Reactory.Models.IUserDocument> {
    const user = await User.findById(userId).exec() as Reactory.Models.IUserDocument;
    if (!user) throw new ApiError('User not found');
    if (typeof user.setPassword === 'function') {
      await user.setPassword(password);
    } else {
      throw new ApiError('User model does not support setPassword');
    }

    if (options.clearSessions === true) {
      (user as any).sessionInfo = [];
    }

    return (await user.save()) as unknown as Reactory.Models.IUserDocument;
  }

  // Delete user (soft delete)
  async deleteUser(id: string): Promise<boolean> {
    const user = await User.findById(id).exec() as Reactory.Models.IUserDocument;
    if (!user) throw new ApiError('User not found');
    user.deleted = true;
    await user.save();
    return true;
  }

  /**
   * Self-registration for anonymous users.
   * No role guard — public endpoint flow only.
   * Finds or creates the organization, creates the user, and assigns memberships.
   * If no username is provided, derives one from the email local-part.
   *
   * ORG-030: when this path *creates* the organization it also seeds the base
   * demographic template set. The organization is written through the model
   * rather than `OrganizationService` precisely because the creating caller is
   * anonymous, so that service's create hook does not run here - this is the
   * second, and only other, organization-creation path in the codebase. An
   * organization that is merely *found* already has (or will get) its own seed
   * history and is deliberately left alone. Seeding is best-effort: the shared
   * helper logs and returns rather than throwing, because a tenant that exists
   * without the base set is recoverable via the idempotent backfill while a
   * failed registration is not.
   */
  async selfRegister(
    userInput: Reactory.Models.IUserCreateParams,
    organizationInput: { name?: string; id?: string },
    partner: Reactory.Models.IReactoryClientDocument,
  ): Promise<{ user: Reactory.Models.IUserDocument; organization: Reactory.Models.IOrganizationDocument }> {
    if (!userInput?.email) throw new UserValidationError('Email is required', { field: 'email' });
    if (!userInput?.password) throw new UserValidationError('Password is required', { field: 'password' });
    if (!partner?._id) throw new ApiError('Partner is required for registration');

    // 1. Resolve username — fall back to sanitized email local-part when blank
    let username = (userInput.username || '').trim().toLowerCase();
    if (!username) {
      const emailLocal = userInput.email.split('@')[0];
      username = emailLocal.toLowerCase().replace(/[^a-z0-9_]/g, '_').slice(0, 50);
      if (username.length < 3) username = username.padEnd(3, '_');
    }
    // Ensure uniqueness: if the derived/provided username is already taken, append a 4-digit suffix
    const existingByUsername = await User.findOne({ username }).then();
    if (existingByUsername) {
      const suffix = Math.floor(1000 + Math.random() * 9000).toString();
      username = `${username.slice(0, 46)}_${suffix}`;
    }

    // 2. Find or create the organization directly via model (bypasses role-guarded service)
    let organization: Reactory.Models.IOrganizationDocument = null;
    const isNewOrg = !organizationInput?.id;
    if (!isNewOrg && ObjectId.isValid(organizationInput.id)) {
      organization = await Organization.findById(organizationInput.id).then();
    } else if (organizationInput?.name) {
      organization = await Organization.findOne(
        { name: { $regex: `^${organizationInput.name.trim()}$`, $options: 'i' } }
      ).then();
      if (!organization) {
        organization = await new Organization({ name: organizationInput.name }).save().then() as Reactory.Models.IOrganizationDocument;

        // ORG-030: only a *newly created* organization needs seeding; a found
        // one keeps whatever an administrator has since configured.
        await seedOrganizationDemographics(`${organization?._id}`, this.context);
      }
    }

    // 3. Ensure email is not already registered
    const existing = await User.findOne({ email: userInput.email }).then();
    if (existing) throw new UserExistsError(`A user with email ${userInput.email} already exists`, { email: userInput.email });

    // 4. Create the user
    const newUser = new User({
      ...userInput,
      username,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    // Activation is server-owned state. The spread above copies whatever the
    // anonymous caller sent, so a crafted `activatedAt` must not survive: only
    // the activation route (or an administrator) may set it.
    (newUser as any).activatedAt = null;
    await newUser.setPassword(userInput.password);
    await newUser.save();

    // 5. Assign memberships
    const roles = isNewOrg ? ['USER', 'ORG_ADMIN'] : ['USER'];
    const clientId = new ObjectId(partner._id);

    const baseMembers = [
      { clientId, provider: 'LOCAL', enabled: true, roles },
    ] as any[];

    if (organization?._id) {
      baseMembers.push({ clientId, organizationId: organization._id, provider: 'LOCAL', enabled: true, roles });
    }

    baseMembers.forEach((m) => newUser.memberships.push(m));
    const savedUser = await newUser.save();

    return { user: savedUser as Reactory.Models.IUserDocument, organization };
  }

  /**
   * Mark an account as activated, idempotently.
   *
   * The conditional update is the whole point: `activatedAt: null` matches both
   * a null and an absent field, so the first call wins and every later call
   * matches nothing. Two clicks on the same activation link therefore cannot
   * produce two writes - the loser is told the account is already activated
   * rather than overwriting the original timestamp, which support relies on.
   *
   * @returns `null` when no such user exists, otherwise the user and whether
   *          this call was the one that activated it.
   */
  async activateUser(
    userId: string,
  ): Promise<{ user: Reactory.Models.IUserDocument; alreadyActivated: boolean } | null> {
    if (!userId || !ObjectId.isValid(userId)) return null;

    const activatedAt = new Date();

    const updated = (await User.findOneAndUpdate(
      { _id: userId, activatedAt: null },
      { $set: { activatedAt, updatedAt: activatedAt } },
      { new: true },
    ).then()) as unknown as Reactory.Models.IUserDocument;

    if (updated) return { user: updated, alreadyActivated: false };

    const existing = (await User.findById(userId).then()) as unknown as Reactory.Models.IUserDocument;
    if (!existing) return null;

    return { user: existing, alreadyActivated: true };
  }

  /**
   * Checks whether a username is already taken.
   * Returns the count of users whose username starts with the given input
   * (useful for suggesting alternatives) and a suggested unique username
   * when the exact name is already in use.
   */
  async checkUsernameExists(
    username: string,
  ): Promise<{ exists: boolean; count: number; suggestion?: string }> {
    if (!username || username.trim().length < 3) {
      return { exists: false, count: 0 };
    }

    const sanitized = username.trim().toLowerCase();

    const count = await User.countDocuments({
      username: { $regex: `^${sanitized}`, $options: 'i' },
    }).then();

    const exact = await User.findOne({ username: sanitized }, { _id: 1 }).then();
    const exists = !!exact;

    if (!exists) {
      return { exists: false, count };
    }

    // Suggest a unique alternative by appending a 4-digit random suffix
    const suffix = Math.floor(1000 + Math.random() * 9000).toString();
    const suggestion = `${sanitized.slice(0, 46)}_${suffix}`;

    return { exists: true, count, suggestion };
  }
}

export default UserService;
