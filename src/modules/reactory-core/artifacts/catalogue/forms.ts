import type { ArtifactCatalogueEntry } from './types';

/**
 * Widgets and layouts for the forms that a page shows.
 *
 * They describe the v5 forms engine, which `saveForm` selects. Every entry was
 * written from the widget's source in the client.
 */

const OPTIONS = 'All options go in "ui:options".';

export const FORM_ENTRIES: ArtifactCatalogueEntry[] = [
  // ── Layouts ───────────────────────────────────────────────────────────────
  {
    kind: 'field',
    fqn: 'GridLayout',
    title: 'Grid of fields',
    description: 'Places the fields of an object on a 12 column grid.',
    tags: ['layout', 'grid', 'columns', 'rows'],
    notes: [
      'Give "xs" for every field. A field without it is one column wide on a phone.',
      'A field that the layout leaves out is not shown.',
      'Fields keep the order of the schema, so list them in that order and let each row add up to 12.',
    ],
    example: {
      'ui:field': 'GridLayout',
      'ui:grid-layout': [
        { firstName: { xs: 12, md: 6 }, lastName: { xs: 12, md: 6 } },
        { email: { xs: 12 } },
      ],
    },
  },
  {
    kind: 'field',
    fqn: 'TabbedLayout',
    title: 'Fields in tabs',
    description: 'Splits the fields of an object over tabs.',
    tags: ['layout', 'tabs'],
    notes: ['To put a form and other blocks in tabs, use a page block of type "tabs".'],
    example: {
      'ui:field': 'TabbedLayout',
      'ui:tab-layout': [
        { fields: ['name', 'email'], title: 'Details', icon: 'person' },
        { field: 'address', title: 'Address' },
      ],
    },
  },
  {
    kind: 'field',
    fqn: 'JsonValueField',
    title: 'Any JSON value',
    description: 'Edits a value whose schema has no type.',
    tags: ['json', 'editor'],
    example: { 'ui:field': 'JsonValueField' },
  },

  // ── Entering values ───────────────────────────────────────────────────────
  {
    kind: 'widget',
    fqn: 'textarea',
    title: 'Text of several lines',
    description: 'A text field with more than one line. Text, number and boolean fields need no widget.',
    tags: ['text', 'input', 'multiline'],
    schemaTypes: ['string'],
    props: [
      { name: 'rows', type: 'number', description: 'Lines shown.' },
      { name: 'maxRows', type: 'number', description: 'Grows up to this many lines.' },
    ],
    example: { 'ui:widget': 'textarea', 'ui:options': { rows: 4 } },
  },
  {
    kind: 'widget',
    fqn: 'SelectWidget',
    title: 'Dropdown',
    description: 'One choice from a fixed list.',
    tags: ['select', 'dropdown', 'enum', 'choice', 'input'],
    schemaTypes: ['string', 'number'],
    props: [
      { name: 'selectOptions', type: 'object[]', required: true, description: '{ value, label, icon }.' },
      { name: 'variant', type: 'string', description: 'outlined, filled or standard.' },
    ],
    notes: ['"enum" in the schema alone gives an empty dropdown. `saveForm` adds this widget for a field with "enum" and no widget.'],
    example: { 'ui:widget': 'SelectWidget', 'ui:options': { selectOptions: [{ value: 'sales', label: 'Sales' }, { value: 'support', label: 'Support' }] } },
  },
  {
    kind: 'widget',
    fqn: 'radio',
    title: 'Radio buttons',
    description: 'One choice with every option visible. Takes the options from "enum" in the schema.',
    tags: ['radio', 'enum', 'choice', 'input'],
    schemaTypes: ['string', 'number', 'boolean'],
    example: { 'ui:widget': 'radio' },
  },
  {
    kind: 'widget',
    fqn: 'checkboxes',
    title: 'Checkboxes',
    description: 'Several choices. The schema is an array with "uniqueItems": true and "enum" in its items.',
    tags: ['checkbox', 'enum', 'multiple', 'choice', 'input'],
    schemaTypes: ['array'],
    example: { 'ui:widget': 'checkboxes' },
  },
  {
    kind: 'widget',
    fqn: 'SelectWithDataWidget',
    title: 'Dropdown filled by a query',
    description: 'Choices that a GraphQL query returns. With multiSelect, an array of them.',
    tags: ['select', 'dropdown', 'graphql', 'data', 'multiple', 'input'],
    schemaTypes: ['string', 'array'],
    props: [
      { name: 'query', type: 'string', required: true, description: 'The GraphQL query.' },
      { name: 'resultItem', type: 'string', required: true, description: 'The field of the response that holds the list.' },
      { name: 'resultsMap', type: 'object', required: true, description: 'Maps the list to key, value and label. Map the id to both key and value.' },
      { name: 'propertyMap', type: 'object', description: 'Maps form values to query variables, such as { "formContext.formData.region": "region" }.' },
      { name: 'multiSelect', type: 'boolean', description: 'Default false. Needs an array field.' },
    ],
    example: {
      'ui:widget': 'SelectWithDataWidget',
      'ui:options': {
        query: 'query Organizations { CoreOrganizations { id name } }',
        resultItem: 'CoreOrganizations',
        resultsMap: { '[].id': ['[].key', '[].value'], '[].name': '[].label' },
      },
    },
  },
  {
    kind: 'widget',
    fqn: 'DateWidget',
    title: 'Date',
    description: 'A date picker. A string with "format": "date" uses it without naming it.',
    tags: ['date', 'calendar', 'input'],
    schemaTypes: ['string'],
    props: [{ name: 'dateFormat', type: 'string', description: 'How the date is shown. Default YYYY-MM-DD, which is also how it is stored.' }],
    example: { 'ui:widget': 'DateWidget', 'ui:options': { dateFormat: 'DD MMM YYYY' } },
  },
  {
    kind: 'widget',
    fqn: 'SliderWidget',
    title: 'Slider',
    description: 'A number, or a range when the field is an array of two numbers.',
    tags: ['slider', 'range', 'number', 'input'],
    schemaTypes: ['number', 'integer', 'array'],
    props: [
      { name: 'min', type: 'number', description: 'Default 0.' },
      { name: 'max', type: 'number', description: 'Default 100.' },
      { name: 'step', type: 'number', description: 'Default 1.' },
    ],
    example: { 'ui:widget': 'SliderWidget', 'ui:options': { min: 0, max: 10, step: 1 } },
  },
  {
    kind: 'widget',
    fqn: 'ChipArrayWidget',
    title: 'List of short texts',
    description: 'Adds and removes short texts, such as tags.',
    tags: ['tags', 'chips', 'array', 'input'],
    schemaTypes: ['array'],
    props: [
      { name: 'label', type: 'string', description: 'Text above the list.' },
      { name: 'placeholder', type: 'string', description: 'Text in the empty input.' },
      { name: 'allowAdd', type: 'boolean', description: 'Default true.' },
      { name: 'allowDelete', type: 'boolean', description: 'Default true.' },
    ],
    example: { 'ui:widget': 'ChipArrayWidget', 'ui:options': { label: 'Tags', placeholder: 'Add a tag' } },
  },
  {
    kind: 'widget',
    fqn: 'EditableTableWidget',
    title: 'Rows that can be edited',
    description: 'An array of objects as a table in which every cell can be edited.',
    tags: ['table', 'array', 'rows', 'input'],
    schemaTypes: ['array', 'object'],
    props: [
      { name: 'columns', type: 'object[]', description: '{ field, title, widget, options, placeholder, width }. `widget` is text, textarea, number, select, checkbox or json. Left out, the columns follow the schema.' },
      { name: 'addLabel', type: 'string', description: 'Text of the add button.' },
      { name: 'emptyText', type: 'string', description: 'Shown without rows.' },
      { name: 'orderable', type: 'boolean', description: 'Lets rows be moved.' },
    ],
    example: {
      'ui:widget': 'EditableTableWidget',
      'ui:options': { addLabel: 'Add a line', columns: [{ field: 'item', title: 'Item', widget: 'text' }, { field: 'quantity', title: 'Quantity', widget: 'number' }] },
    },
  },
  {
    kind: 'widget',
    fqn: 'RichEditorWidget',
    title: 'Rich text',
    description: 'An editor for formatted text, or for code when a format is given.',
    tags: ['text', 'html', 'editor', 'code', 'input'],
    schemaTypes: ['string'],
    props: [{ name: 'format', type: 'string', description: 'Left out: formatted text, stored as HTML. Otherwise markdown, json, yaml, sql, graphql, javascript and others.' }],
    example: { 'ui:widget': 'RichEditorWidget' },
  },
  {
    kind: 'widget',
    fqn: 'JsonEditorWidget',
    title: 'JSON editor',
    description: 'Edits an object or array as JSON.',
    tags: ['json', 'editor', 'input'],
    schemaTypes: ['object', 'array', 'string'],
    props: [{ name: 'minRows', type: 'number', description: 'Default 8.' }],
    example: { 'ui:widget': 'JsonEditorWidget', 'ui:options': { minRows: 6 } },
  },
  {
    kind: 'widget',
    fqn: 'HiddenWidget',
    title: 'Hidden value',
    description: 'Keeps a value in the form without showing it.',
    tags: ['hidden'],
    schemaTypes: ['string', 'number', 'boolean'],
    example: { 'ui:widget': 'HiddenWidget' },
  },

  // ── Showing values ────────────────────────────────────────────────────────
  {
    kind: 'widget',
    fqn: 'MaterialTableWidget',
    title: 'Table that the server pages',
    description: 'Rows from a query in the form\'s "graphql.queries", with paging and search on the server. For rows that the page already holds, use the component core.ArtifactTable.',
    tags: ['table', 'grid', 'data', 'paging', 'search', 'graphql'],
    schemaTypes: ['array'],
    props: [
      { name: 'remoteData', type: 'boolean', required: true, description: 'Set true.' },
      { name: 'query', type: 'string', required: true, description: 'A key in "graphql.queries". That query\'s resultMap must give { paging: { total }, data: [] }.' },
      { name: 'variables', type: 'object', description: 'Maps { query, formContext, props } to variables. query.search is the search text. "paging" is always sent.' },
      { name: 'columns', type: 'object[]', required: true, description: '{ field, title, format, component, props, propsMap }. `format` is text such as "${rowData.name}".' },
      { name: 'search', type: 'boolean', description: 'Shows the search box.' },
      { name: 'refreshEvents', type: 'object[]', description: '[{ "name": "acme.saved" }] loads the rows again when that event is emitted.' },
    ],
    notes: ['The array in the schema needs "items".', 'Sorting by column is not supported.'],
    example: {
      'ui:widget': 'MaterialTableWidget',
      'ui:options': {
        remoteData: true,
        query: 'users',
        search: true,
        variables: { 'query.search': 'filter.searchString' },
        columns: [{ field: 'firstName', title: 'Name' }, { field: 'email', title: 'Email' }],
      },
    },
  },
  {
    kind: 'widget',
    fqn: 'LabelWidget',
    title: 'Read-only text',
    description: 'Shows a value without letting anyone change it.',
    tags: ['label', 'display', 'text'],
    schemaTypes: ['string', 'number', 'boolean'],
    props: [
      { name: 'format', type: 'string', description: 'Text with the value, such as "Total: ${formData}".' },
      { name: 'variant', type: 'string', description: 'A Material text style. Default h6.' },
      { name: 'icon', type: 'string', description: 'A Material icon name.' },
      { name: 'iconPosition', type: 'string', description: 'left, right or inline.' },
      { name: 'emptyText', type: 'string', description: 'Shown without a value.' },
    ],
    example: { 'ui:widget': 'LabelWidget', 'ui:options': { variant: 'body1', icon: 'info', iconPosition: 'left' } },
  },
  {
    kind: 'widget',
    fqn: 'StatusBadgeWidget',
    title: 'Status',
    description: 'A value as a coloured label.',
    tags: ['status', 'badge', 'display'],
    schemaTypes: ['string'],
    props: [
      { name: 'colorMap', type: 'object', description: 'Maps a status to a colour.' },
      { name: 'iconMap', type: 'object', description: 'Maps a status to a Material icon name.' },
    ],
    example: { 'ui:widget': 'StatusBadgeWidget', 'ui:options': { colorMap: { late: '#ff9800' }, iconMap: { late: 'warning' } } },
  },
  {
    kind: 'widget',
    fqn: 'RelativeTimeWidget',
    title: 'Relative time',
    description: 'A date as "2 hours ago".',
    tags: ['date', 'time', 'display'],
    schemaTypes: ['string'],
    props: [{ name: 'format', type: 'string', description: 'relative (default), absolute or custom.' }],
    example: { 'ui:widget': 'RelativeTimeWidget' },
  },
  {
    kind: 'widget',
    fqn: 'StaticContentWidget',
    title: 'Managed content in a form',
    description: 'Shows managed content between the fields.',
    tags: ['content', 'help', 'text', 'display'],
    schemaTypes: ['string'],
    props: [{ name: 'slug', type: 'string', required: true, description: 'The slug of the content.' }],
    example: { 'ui:widget': 'StaticContentWidget', 'ui:options': { slug: 'privacy-notice' } },
  },
].map((entry) => ({
  ...entry,
  notes: entry.kind === 'widget' && entry.props ? [OPTIONS, ...(entry.notes || [])] : entry.notes,
})) as ArtifactCatalogueEntry[];

/** Widget names that the v5 engine resolves besides those in the catalogue. */
export const OTHER_WIDGETS = [
  // From the engine itself.
  'text', 'TextareaWidget', 'password', 'email', 'uri', 'updown', 'range', 'checkbox', 'hidden', 'date', 'datetime', 'color',
  // Registered by the client.
  'AutoCompleteDropDown', 'AutoCompleteWidget', 'LineChartWidget', 'PieChartWidget', 'CompanyLogoWidget',
  'ConditionalIconWidget', 'ColumnSelectorWidget', 'ContentWidget', 'DynamicWidget', 'LabelWidgetV2', 'LinkField',
  'LinkFieldWidget', 'MaterialListWidget', 'ProgressWidget', 'ReactoryD3Widget', 'ReactoryDropZoneWidget',
  'ReactoryGoogleMapWidget', 'ReactoryImageWidget', 'ImageWidget', 'SearchWidget', 'SelectWithData', 'JSONEditorWidget',
  'ToolbarWidget', 'ReactorChatButtonWidget', 'CardWidget', 'IconPickerWidget', 'StatusBadge', 'UserAvatar',
  'UserAvatarWidget', 'RelativeTime', 'CountBadge', 'CountBadgeWidget', 'CalendarWidget', 'MiniCalendarWidget',
  'EventEditorWidget', 'EventListWidget',
];

/** Widgets that are registered but do not work, with what to use instead. */
export const BROKEN_WIDGETS: Record<string, string> = {
  DateSelectorWidget: 'shows nothing. Use DateWidget.',
  UserSelectorWidget: 'does not work in this engine. Use UserAvatarWidget with "editable": true.',
  UserWidgetWithSearch: 'does not work in this engine. Use UserAvatarWidget with "editable": true.',
  RecordLookupWidget: 'does not work in this engine. Use SelectWithDataWidget.',
  DataPageWidget: 'does not work in this engine. Use MaterialTableWidget.',
  StepperWidget: 'does not work in this engine. Use the TabbedLayout field.',
  ColumnFilterWidget: 'never reports its value. Use SelectWidget.',
  ReactoryColorPicker: 'does not work. Use "color".',
  SchemaSelectorWidget: 'does not work in this engine.',
  BarChartWidget: 'draws sample data when it has none. Use a component block with core.BarChart.',
  ComposedChartWidget: 'draws sample data when it has none. Use a component block with core.ComposedChart.',
  FunnelChartWidget: 'draws sample data when it has none. Use a component block with core.FunnelChart.',
  select: 'shows an empty list. Use SelectWidget with "selectOptions".',
  SwitchWidget: 'does not exist. A boolean field needs no widget.',
  TextAreaWidget: 'does not exist. Use "textarea".',
};
