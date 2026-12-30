import mongoose from 'mongoose';

const { ObjectId, Mixed } = mongoose.Schema.Types;

/**
 * Style of a menu entry at some screen sizes, as MUI `sx` objects. No default:
 * Mongoose gives an array path an empty array otherwise, and every entry would
 * then be stored with styles it never configured.
 */
const MenuItemViewports = {
  type: [
    {
      sizes: [String],
      minWidth: Number,
      maxWidth: Number,
      sx: Mixed,
      _id: false,
    },
  ],
  default: undefined as undefined,
};

/** What a menu entry looks like, besides its title. */
const MenuItemAppearance = {
  icon: String,
  /** Picture shown in place of the icon. */
  image: String,
  /** MUI `sx` style for the entry at every size. */
  sx: Mixed,
  viewports: MenuItemViewports,
};

/**
 * Schema for a menu entry item. Supports n-level nesting
 * via a self-referencing `items` field added after definition.
 */
const MenuEntrySchema = new mongoose.Schema({
  id: ObjectId,
  ordinal: Number,
  title: String,
  link: String,
  external: Boolean,
  ...MenuItemAppearance,
  roles: [String],
  enabled: {
    type: Boolean,
    default: true,
  },
  featureFlags: [String],
});

// Self-reference to support n-level nested menu items
MenuEntrySchema.add({
  items: [MenuEntrySchema],
});

const MenuItemSchema = new mongoose.Schema({
  id: ObjectId,
  ordinal: Number,
  title: String,
  link: String,
  external: Boolean,
  ...MenuItemAppearance,
  roles: [String],
  enabled: {
    type: Boolean,
    default: true,
  },
  featureFlags: [String],
});

// Self-reference to support n-level nested menu items
MenuItemSchema.add({
  items: [{ type: ObjectId, ref: 'MenuItem' }],
});

export const MenuItemModel = mongoose.model('MenuItem', MenuItemSchema, 'reactory_menu_items');

const MenuSchema = new mongoose.Schema({
  id: ObjectId,
  key: {
    type: String,
    lowercase: true,
  },
  client: {
    type: ObjectId,
    ref: 'ReactoryClient',
  },
  entries: [MenuEntrySchema],
  name: String,
  target: String,
  icon: String,
  roles: [String],
  enabled: {
    type: Boolean,
    default: true,
  },
  featureFlags: [String],
  createdAt: Date,
  updatedAt: Date,
});

MenuSchema.index({ client: 1, key: -1 });
const MenuModel = mongoose.model('Menu', MenuSchema, 'reactory_menus');
export default MenuModel;
