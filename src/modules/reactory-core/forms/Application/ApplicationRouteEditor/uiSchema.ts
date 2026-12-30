import Reactory from '@reactorynet/reactory-core';

const uiSchema: Reactory.Schema.IFormUISchema = {
  'ui:form': {
    showSubmit: true,
    showHelp: false,
    showRefresh: false,
  },
  'ui:field': 'GridLayout',
  'ui:grid-layout': [
    { key: { xs: 12, sm: 6 }, path: { xs: 12, sm: 6 } },
    { title: { xs: 12, sm: 6 }, componentFqn: { xs: 12, sm: 6 } },
    { exact: { xs: 6, sm: 3 }, public: { xs: 6, sm: 3 }, redirect: { xs: 12, sm: 6 } },
    { roles: { xs: 12 } },
    { componentProps: { xs: 12 } },
    { header: { xs: 12 } },
    { footer: { xs: 12 } },
  ],
  id: {
    'ui:widget': 'hidden',
  },
  key: {
    'ui:placeholder': 'e.g. dashboard',
    'ui:options': {
      helperText: 'Unique identifier for the route',
    },
  },
  path: {
    'ui:placeholder': 'e.g. /dashboard or /users/:id',
    'ui:options': {
      helperText: 'Route path pattern',
    },
  },
  title: {
    'ui:placeholder': 'e.g. Dashboard',
    'ui:options': {
      helperText: 'Display title for the route',
    },
  },
  componentFqn: {
    'ui:placeholder': 'e.g. namespace.ComponentName@1.0.0',
    'ui:options': {
      helperText: 'Fully qualified component name',
    },
  },
  roles: {
    // ChipArrayWidget is a registered catalogue widget. The previous
    // 'TagsWidget' name did not exist in any catalogue, which is one of the
    // reasons this form was non-functional.
    'ui:widget': 'ChipArrayWidget',
    'ui:options': {
      helperText: 'Roles required to access this route',
      placeholder: 'Add a role...',
    },
  },
  redirect: {
    'ui:placeholder': 'e.g. /new-path',
    'ui:options': {
      helperText: 'Redirect path if the component is no longer available',
    },
  },
  componentProps: {
    'ui:widget': 'JsonEditorWidget',
    'ui:options': {
      helperText: 'JSON properties to pass to the component',
    },
  },
  header: {
    'ui:options': { variant: 'section' },
    'ui:grid-layout': [
      {
        show: { xs: 12, sm: 4 },
        title: { xs: 12, sm: 4 },
        componentFqn: { xs: 12, sm: 4 },
      },
      { props: { xs: 12 } },
      { propsMap: { xs: 12 } },
      { viewports: { xs: 12 } },
    ],
    show: { 'ui:widget': 'CheckboxWidget' },
    props: {
      'ui:widget': 'JsonEditorWidget',
      'ui:options': { helperText: 'Props passed to the header component' },
    },
    propsMap: {
      'ui:widget': 'JsonEditorWidget',
      'ui:options': { helperText: 'Declarative props mapping for the header component' },
    },
    viewports: {
      'ui:widget': 'JsonEditorWidget',
      'ui:options': {
        helperText: 'A different header per viewport size, e.g. [{ "sizes": ["mobile"], "componentFqn": "reactory.MobileBottomHeader@1.0.0" }]',
      },
    },
  },
  footer: {
    'ui:options': { variant: 'section' },
    'ui:grid-layout': [
      {
        show: { xs: 12, sm: 4 },
        title: { xs: 12, sm: 4 },
        componentFqn: { xs: 12, sm: 4 },
      },
      { props: { xs: 12 } },
      { propsMap: { xs: 12 } },
      { viewports: { xs: 12 } },
    ],
    show: { 'ui:widget': 'CheckboxWidget' },
    props: {
      'ui:widget': 'JsonEditorWidget',
      'ui:options': { helperText: 'Props passed to the footer component' },
    },
    propsMap: {
      'ui:widget': 'JsonEditorWidget',
      'ui:options': { helperText: 'Declarative props mapping for the footer component' },
    },
    viewports: {
      'ui:widget': 'JsonEditorWidget',
      'ui:options': {
        helperText: 'A different footer per viewport size, e.g. [{ "sizes": ["mobile"], "componentFqn": "reactory.BottomNavigationFooter@1.0.0" }]',
      },
    },
  },
};

export default uiSchema;
