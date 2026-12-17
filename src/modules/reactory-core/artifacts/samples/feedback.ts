import type { ArtifactSample } from './index';

const FORM_ID = 'artifacts.SampleFeedback@1.0.0';

const feedback: ArtifactSample = {
  name: 'feedback',
  title: 'A form that stores its answers, and the answers for administrators',
  shows: [
    'a form with a grid layout',
    'storing answers without a mutation of your own',
    'a dropdown, radio buttons and a slider',
    'a data source and a block for one role only',
    'a table',
  ],
  content: [],
  forms: [
    {
      nameSpace: 'artifacts',
      name: 'SampleFeedback',
      version: '1.0.0',
      title: 'Feedback',
      description: 'Collects feedback about an event',
      roles: ['USER'],
      schema: {
        type: 'object',
        required: ['session', 'comment'],
        properties: {
          session: { type: 'string', title: 'Session', enum: ['keynote', 'workshop', 'panel'] },
          again: { type: 'string', title: 'Would you come again?', enum: ['yes', 'no', 'maybe'] },
          rating: { type: 'number', title: 'Rating', default: 5 },
          comment: { type: 'string', title: 'What should we change?', minLength: 10 },
        },
      },
      uiSchema: {
        'ui:form': { submitProps: { titleText: 'Send' }, submitIcon: 'send', showRefresh: false },
        'ui:field': 'GridLayout',
        'ui:grid-layout': [
          { session: { xs: 12, md: 6 }, again: { xs: 12, md: 6 } },
          { rating: { xs: 12 } },
          { comment: { xs: 12 } },
        ],
        again: { 'ui:widget': 'radio' },
        rating: { 'ui:widget': 'SliderWidget', 'ui:options': { min: 0, max: 10, step: 1 } },
        comment: { 'ui:widget': 'textarea', 'ui:options': { rows: 4 } },
      },
      submission: { enabled: true, readRoles: ['ADMIN'], successMessage: 'Thank you for your feedback' },
    },
  ],
  artifact: {
    slug: 'sample-feedback',
    title: 'Tell us what you think',
    description: 'It takes about two minutes',
    icon: 'rate_review',
    tags: ['sample', 'form'],
    roles: ['USER'],
    definition: {
      maxWidth: 'md',
      dataSources: [
        {
          id: 'answers',
          roles: ['ADMIN'],
          query: `query Answers($fqn: String!, $paging: PagingRequest) {
  ReactoryFormSubmissions(fqn: $fqn, paging: $paging) {
    submissions { id createdAt formData }
  }
}`,
          variables: { fqn: FORM_ID, paging: { page: 1, pageSize: 100 } },
          resultPath: 'ReactoryFormSubmissions.submissions',
          refreshSeconds: 60,
        },
      ],
      blocks: [
        { id: 'form', type: 'form', formId: FORM_ID, surface: 'paper' },
        {
          id: 'answers',
          type: 'component',
          title: 'Answers',
          description: 'Only administrators see this part.',
          roles: ['ADMIN'],
          surface: 'outlined',
          componentFqn: 'core.ArtifactTable@1.0.0',
          props: {
            rows: '${data.answers}',
            emptyMessage: 'No answers yet.',
            columns: [
              { field: 'createdAt', title: 'When', format: 'datetime' },
              { field: 'formData.session', title: 'Session' },
              { field: 'formData.rating', title: 'Rating', format: 'integer' },
              { field: 'formData.again', title: 'Again', chipColors: { yes: 'success', no: 'error', maybe: 'warning' } },
              { field: 'formData.comment', title: 'Comment' },
            ],
          },
        },
      ],
    },
  },
};

export default feedback;
