import type { ArtifactSample } from './index';

const FORM_ID = 'artifacts.SampleDashboardView@1.0.0';

const salesDashboard: ArtifactSample = {
  name: 'sales-dashboard',
  title: 'Dashboard on data that the page holds',
  shows: [
    'headline numbers in a row',
    'charts and a table on the same data',
    'tabs',
    'a form bound to page data with bindTo',
    'showing a block with "when"',
  ],
  content: [],
  forms: [
    {
      nameSpace: 'artifacts',
      name: 'SampleDashboardView',
      version: '1.0.0',
      title: 'View',
      roles: ['USER'],
      schema: {
        type: 'object',
        properties: {
          show: { type: 'string', title: 'Show', enum: ['chart', 'table'], enumNames: ['As a chart', 'As a table'] },
        },
      },
      uiSchema: {
        'ui:form': { showSubmit: false, showRefresh: false, toolbarPosition: 'none' },
        show: { 'ui:widget': 'radio', 'ui:options': { inline: true } },
      },
    },
  ],
  artifact: {
    slug: 'sample-sales-dashboard',
    title: 'Sales',
    description: 'First half of the year, with sample figures',
    icon: 'query_stats',
    tags: ['sample', 'dashboard'],
    roles: [],
    definition: {
      maxWidth: 'xl',
      data: {
        view: { show: 'chart' },
        totals: { revenue: 702000, orders: 5320, returns: 2.4 },
        months: [
          { month: 'Jan', online: 62000, store: 41000, orders: 780 },
          { month: 'Feb', online: 68000, store: 39000, orders: 810 },
          { month: 'Mar', online: 74000, store: 43000, orders: 890 },
          { month: 'Apr', online: 71000, store: 45000, orders: 900 },
          { month: 'May', online: 82000, store: 46000, orders: 960 },
          { month: 'Jun', online: 86000, store: 45000, orders: 980 },
        ],
        regions: [{ name: 'Europe', value: 45 }, { name: 'North America', value: 35 }, { name: 'Asia', value: 20 }],
      },
      blocks: [
        {
          id: 'revenue',
          type: 'component',
          surface: 'card',
          size: { xs: 12, sm: 4 },
          componentFqn: 'core.ArtifactStat@1.0.0',
          props: { label: 'Revenue', value: '${data.totals.revenue}', format: 'currency', currency: 'EUR', decimals: 0, change: 8.2, icon: 'payments' },
        },
        {
          id: 'orders',
          type: 'component',
          surface: 'card',
          size: { xs: 12, sm: 4 },
          componentFqn: 'core.ArtifactStat@1.0.0',
          props: { label: 'Orders', value: '${data.totals.orders}', format: 'integer', change: 3.1, icon: 'shopping_cart' },
        },
        {
          id: 'returns',
          type: 'component',
          surface: 'card',
          size: { xs: 12, sm: 4 },
          componentFqn: 'core.ArtifactStat@1.0.0',
          props: { label: 'Returns', value: '${data.totals.returns}', format: 'percent', change: -0.4, goodDirection: 'down', icon: 'undo' },
        },
        {
          id: 'details',
          type: 'tabs',
          panels: [
            {
              id: 'by-month',
              title: 'By month',
              icon: 'calendar_month',
              blocks: [
                { id: 'view', type: 'form', formId: FORM_ID, bindTo: 'view', formData: { show: 'chart' } },
                {
                  id: 'month-chart',
                  type: 'component',
                  when: { path: 'data.view.show', notEquals: 'table' },
                  componentFqn: 'core.BarChart@1.0.0',
                  props: {
                    xAxisKey: 'month',
                    data: '${data.months}',
                    bars: [
                      { dataKey: 'online', name: 'Online', fill: '#4e79a7', stackId: 'sales' },
                      { dataKey: 'store', name: 'Store', fill: '#f28e2b', stackId: 'sales' },
                    ],
                  },
                },
                {
                  id: 'month-table',
                  type: 'component',
                  when: { path: 'data.view.show', equals: 'table' },
                  componentFqn: 'core.ArtifactTable@1.0.0',
                  props: {
                    rows: '${data.months}',
                    dense: true,
                    columns: [
                      { field: 'month', title: 'Month' },
                      { field: 'online', title: 'Online', format: 'currency', currency: 'EUR', decimals: 0 },
                      { field: 'store', title: 'Store', format: 'currency', currency: 'EUR', decimals: 0 },
                      { field: 'orders', title: 'Orders', format: 'integer' },
                    ],
                  },
                },
              ],
            },
            {
              id: 'by-region',
              title: 'By region',
              icon: 'public',
              blocks: [
                {
                  id: 'region-chart',
                  type: 'component',
                  size: { xs: 12, md: 6 },
                  componentFqn: 'core.PieChart@1.0.0',
                  props: { data: '${data.regions}', innerRadius: 60 },
                },
                {
                  id: 'region-text',
                  type: 'content',
                  size: { xs: 12, md: 6 },
                  content: '### Where it comes from\n\n**${data.regions[0].name}** is the largest region with ${data.regions[0].value}% of the revenue.',
                },
              ],
            },
          ],
        },
      ],
    },
  },
};

export default salesDashboard;
