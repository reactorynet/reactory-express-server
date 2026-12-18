import Reactory from '@reactorynet/reactory-core';

const slotViewports: Reactory.Schema.IArraySchema = {
  type: 'array',
  title: 'Viewports',
  items: {
    type: 'object',
    properties: {
      sizes: { type: 'array', title: 'Sizes', items: { type: 'string' } },
      minWidth: { type: 'number', title: 'Minimum Width' },
      maxWidth: { type: 'number', title: 'Maximum Width' },
      show: { type: 'boolean', title: 'Show' },
      componentFqn: { type: 'string', title: 'Component FQN' },
      props: { type: 'object', title: 'Props', additionalProperties: true },
      propsMap: { type: 'object', title: 'Props Map', additionalProperties: true },
    },
  },
};

const schema: Reactory.Schema.ISchema = {
  type: 'object',
  required: ['key', 'path', 'componentFqn'],
  properties: {
    id: {
      type: 'string',
      title: 'Route ID',
    },
    key: {
      type: 'string',
      title: 'Route Key',
    },
    path: {
      type: 'string',
      title: 'Path',
    },
    title: {
      type: 'string',
      title: 'Title',
    },
    componentFqn: {
      type: 'string',
      title: 'Component FQN',
    },
    exact: {
      type: 'boolean',
      title: 'Exact Match',
      default: true,
    },
    public: {
      type: 'boolean',
      title: 'Public Route',
      default: false,
    },
    roles: {
      type: 'array',
      title: 'Required Roles',
      items: {
        type: 'string',
      },
    },
    redirect: {
      type: 'string',
      title: 'Redirect Path',
    },
    componentProps: {
      type: 'object',
      title: 'Component Props',
      additionalProperties: true,
    },
    header: {
      type: 'object',
      title: 'Header Slot',
      properties: {
        show: { type: 'boolean', title: 'Show', default: true },
        title: { type: 'string', title: 'Title' },
        componentFqn: { type: 'string', title: 'Component FQN' },
        props: { type: 'object', title: 'Props', additionalProperties: true },
        propsMap: { type: 'object', title: 'Props Map', additionalProperties: true },
        viewports: slotViewports,
      },
    },
    footer: {
      type: 'object',
      title: 'Footer Slot',
      properties: {
        show: { type: 'boolean', title: 'Show', default: true },
        title: { type: 'string', title: 'Title' },
        componentFqn: { type: 'string', title: 'Component FQN' },
        props: { type: 'object', title: 'Props', additionalProperties: true },
        propsMap: { type: 'object', title: 'Props Map', additionalProperties: true },
        viewports: slotViewports,
      },
    },
  },
};

export default schema;
