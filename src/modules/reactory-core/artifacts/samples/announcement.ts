import type { ArtifactSample } from './index';

const announcement: ArtifactSample = {
  name: 'announcement',
  title: 'Announcement with a diagram and comments',
  shows: ['managed content', 'text with templates', 'a diagram', 'an accordion', 'comments'],
  content: [
    {
      slug: 'sample-release-process',
      title: 'How we release',
      format: 'markdown',
      content: [
        '## What changes',
        '',
        'Every change now goes through the same four steps, whichever team makes it.',
        '',
        '| Step | Who | How long |',
        '|---|---|---|',
        '| Build | Pipeline | 10 minutes |',
        '| Review | Another engineer | Same day |',
        '| Staging | Pipeline | 1 hour |',
        '| Release | Team lead | Any weekday |',
        '',
        '## What you need to do',
        '',
        'Nothing for changes that are already open. New changes follow the steps above.',
      ].join('\n'),
    } as ArtifactSample['content'][number],
  ],
  forms: [],
  artifact: {
    slug: 'sample-announcement',
    title: 'A new release process',
    description: 'What changes, and what it means for you',
    icon: 'campaign',
    tags: ['sample', 'announcement'],
    roles: [],
    definition: {
      maxWidth: 'lg',
      blocks: [
        { id: 'greeting', type: 'content', content: 'Hello ${user.firstName}, this page explains how we release from now on.' },
        { id: 'body', type: 'content', slug: 'sample-release-process', size: { xs: 12, md: 7 } },
        {
          id: 'flow',
          type: 'component',
          title: 'The steps',
          surface: 'outlined',
          size: { xs: 12, md: 5 },
          componentFqn: 'core.MermaidDiagram@1.0.0',
          props: {
            editable: false,
            showToolbar: false,
            children: 'flowchart TD\n  A[Build] --> B[Review]\n  B --> C[Staging]\n  C --> D{All good?}\n  D -->|yes| E[Release]\n  D -->|no| A',
          },
        },
        {
          id: 'questions',
          type: 'accordion',
          title: 'Questions',
          panels: [
            {
              id: 'urgent',
              title: 'What about an urgent fix?',
              blocks: [{ id: 'urgent-answer', type: 'content', content: 'An urgent fix skips staging. The review stays.' }],
            },
            {
              id: 'rollback',
              title: 'How do I roll back?',
              blocks: [{ id: 'rollback-answer', type: 'content', content: 'Release the previous version again. It takes about ten minutes.' }],
            },
          ],
        },
        {
          id: 'discussion',
          type: 'component',
          componentFqn: 'core.Comments@1.0.0',
          props: { contextId: 'artifact-${artifact.slug}', title: 'Discussion' },
        },
      ],
    },
  },
};

export default announcement;
