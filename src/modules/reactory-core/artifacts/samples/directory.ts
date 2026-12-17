import type { ArtifactSample } from './index';

const FORM_ID = 'artifacts.SampleDirectoryFilter@1.0.0';

const directory: ArtifactSample = {
  name: 'directory',
  title: 'A list from the server with a filter',
  shows: [
    'a live GraphQL data source',
    'a form whose values are query variables, so that the list follows the filter',
    'a table with links and coloured labels',
  ],
  content: [],
  forms: [
    {
      nameSpace: 'artifacts',
      name: 'SampleDirectoryFilter',
      version: '1.0.0',
      title: 'Filter',
      roles: ['USER'],
      schema: {
        type: 'object',
        properties: {
          search: { type: 'string', title: 'Title contains' },
          status: { type: 'string', title: 'Status', enum: ['published', 'draft'] },
        },
      },
      uiSchema: {
        // The button sends the filter, so that the query does not run on every key.
        'ui:form': { submitProps: { titleText: 'Search', requireDirty: false }, submitIcon: 'search', showRefresh: false },
        'ui:field': 'GridLayout',
        'ui:grid-layout': [{ search: { xs: 12, md: 8 }, status: { xs: 12, md: 4 } }],
      },
    },
  ],
  artifact: {
    slug: 'sample-directory',
    title: 'Pages in this application',
    icon: 'list_alt',
    tags: ['sample', 'data'],
    roles: [],
    definition: {
      maxWidth: 'lg',
      data: { filter: { search: '' } },
      dataSources: [
        {
          id: 'pages',
          query: `query Pages($search: String, $status: String) {
  ReactoryArtifacts(search: $search, status: $status, paging: { page: 1, pageSize: 100 }) {
    paging { total }
    artifacts { id title description status url updatedAt }
  }
}`,
          variables: { search: '${data.filter.search}', status: '${data.filter.status}' },
          resultPath: 'ReactoryArtifacts',
        },
      ],
      blocks: [
        { id: 'filter', type: 'form', formId: FORM_ID, bindTo: 'filter', bindOn: 'submit', surface: 'outlined' },
        {
          id: 'list',
          type: 'component',
          title: 'Pages found: ${data.pages.paging.total}',
          componentFqn: 'core.ArtifactTable@1.0.0',
          props: {
            rows: '${data.pages.artifacts}',
            emptyMessage: 'No page matches this filter.',
            columns: [
              { field: 'title', title: 'Title', linkField: 'url' },
              { field: 'description', title: 'Description' },
              { field: 'status', title: 'Status', chipColors: { published: 'success', draft: 'warning' } },
              { field: 'updatedAt', title: 'Changed', format: 'date' },
            ],
          },
        },
      ],
    },
  },
};

export default directory;
