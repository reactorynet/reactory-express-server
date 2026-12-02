import fs from 'fs';
import path from 'path';
import vm from 'vm';
import { transformSync } from '@babel/core';
import * as React from 'react';
import { createRoot, Root } from 'react-dom/client';
// The server already locks jsdom 9 through its HTML tooling. Use its legacy
// API explicitly; it predates JSDOM and does not ship TypeScript declarations.
const jsdom: { jsdom: (html: string) => { defaultView: Window } } = require('jsdom');

/** Execute the shipped TSX (including registration), rather than testing a copy
 * of the component. Classic JSX compilation exposes the pre-fix React binding
 * error; real React rendering catches hook-order errors across data loading. */
describe('SupportTicketDetailPanel runtime', () => {
  let Panel: React.ComponentType<any>;
  let root: Root;
  let container: HTMLDivElement;
  let dom: { window: Window };
  let reactory: any;
  let previousGlobals: Record<string, PropertyDescriptor | undefined>;
  const ticketA = { id: 'ticket-a', reference: 'ACME/20261202/A', status: 'open', comments: [] as unknown[], documents: [] as unknown[] };
  const ticketB = { ...ticketA, id: 'ticket-b', reference: 'ACME/20261202/B' };

  const box = ({ children }: any) => React.createElement('div', null, children);
  const Overview = ({ ticket }: any) => React.createElement('p', { 'data-testid': 'overview' }, ticket.reference);
  const Comments = ({ ticket }: any) => React.createElement('p', { 'data-testid': 'comments' }, ticket.id);
  const dependencies = {
    React,
    Material: { MaterialCore: {
      Box: box, Typography: box, Icon: box, Badge: box,
      Tabs: ({ children, onChange }: any) => React.createElement('div', null,
        React.Children.map(children, (child, index) => React.cloneElement(child as React.ReactElement<any>, {
          onClick: () => onChange(null, index),
        }))),
      Tab: ({ label, onClick }: any) => React.createElement('button', { onClick }, label),
    } },
    SupportTicketOverview: Overview, SupportTicketComments: Comments,
    SupportTicketAttachments: box, SupportTicketActivity: box, SupportTicketRelated: box,
  };

  beforeAll(() => {
    previousGlobals = {};
    dom = { window: jsdom.jsdom('<!doctype html><html><body></body></html>').defaultView };
    for (const [key, value] of Object.entries({
      window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true,
    })) {
      previousGlobals[key] = Object.getOwnPropertyDescriptor(globalThis, key);
      Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
    }
    const source = fs.readFileSync(path.resolve(__dirname, '../Widgets/core.SupportTicketDetailPanel.tsx'), 'utf8');
    const code = transformSync(source, {
      filename: 'core.SupportTicketDetailPanel.tsx', configFile: false, babelrc: false,
      presets: [
        ['@babel/preset-env', { targets: { ie: '11' } }],
        '@babel/preset-react', '@babel/preset-typescript',
      ],
    })!.code!;
    const registerComponent = jest.fn((_namespace, _name, _version, component) => { Panel = component; });
    vm.runInNewContext(code, {
      exports: {}, require,
      window: { reactory: { api: { registerComponent, amq: { raiseReactoryPluginEvent: jest.fn() } } } },
    });
    expect(registerComponent).toHaveBeenCalled();
  });

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    reactory = {
      getComponents: jest.fn(() => dependencies),
      getComponent: jest.fn(() => React),
      on: jest.fn(), off: jest.fn(),
      graphqlQuery: jest.fn().mockResolvedValue({ data: { getCommentsByContext: { paging: { total: 0 } } } }),
    };
  });

  afterEach(async () => {
    await React.act(async () => root.unmount());
    container.remove();
  });

  afterAll(() => {
    dom.window.close();
    for (const [key, descriptor] of Object.entries(previousGlobals)) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete (globalThis as any)[key];
    }
  });

  const renderPanel = async (props: any = {}) => {
    await React.act(async () => root.render(React.createElement(Panel, { reactory, ...props })));
  };

  it.each([undefined, null, {}])('renders safely before a ticket arrives (%p)', async formData => {
    await renderPanel({ formData });
    expect(container.textContent).toContain('No ticket data available');
    expect(reactory.on).not.toHaveBeenCalled();
    expect(reactory.graphqlQuery).not.toHaveBeenCalled();
  });

  it('loads from direct-widget formData and returns to empty without changing hook order', async () => {
    await renderPanel();
    await renderPanel({ formData: ticketA });
    expect(container.querySelector('[data-testid="overview"]')?.textContent).toBe(ticketA.reference);
    expect(reactory.on).toHaveBeenCalledWith('core.SupportTicketChanged', expect.any(Function));
    await renderPanel({ formData: null });
    expect(container.textContent).toContain('No ticket data available');
    expect(reactory.off).toHaveBeenCalledWith('core.SupportTicketChanged', expect.any(Function));
  });

  it('preserves the grid ticket contract and its precedence over formData', async () => {
    await renderPanel({ ticket: ticketA, formData: ticketB });
    expect(container.querySelector('[data-testid="overview"]')?.textContent).toBe(ticketA.reference);
  });

  it('updates data for the same ticket and handles live change events', async () => {
    await renderPanel({ formData: ticketA });
    await renderPanel({ formData: { ...ticketA, reference: 'updated' } });
    expect(container.querySelector('[data-testid="overview"]')?.textContent).toBe('updated');
    const handler = reactory.on.mock.calls.find(([event]: any[]) => event === 'core.SupportTicketChanged')[1];
    await React.act(async () => handler({ ticketId: ticketA.id, ticket: { reference: 'live update' } }));
    expect(container.querySelector('[data-testid="overview"]')?.textContent).toBe('live update');
  });

  it('isolates state across ticket navigation and restores the selected tab for a returning ticket', async () => {
    await renderPanel({ ticket: ticketA });
    const comments = Array.from(container.querySelectorAll('button')).find(button => button.textContent === 'Comments')!;
    await React.act(async () => comments.click());
    expect(container.querySelector('[data-testid="comments"]')?.textContent).toBe(ticketA.id);
    await renderPanel({ ticket: ticketB });
    expect(container.querySelector('[data-testid="overview"]')?.textContent).toBe(ticketB.reference);
    expect(reactory.off).toHaveBeenCalled();
    await renderPanel({ ticket: ticketA });
    expect(container.querySelector('[data-testid="comments"]')?.textContent).toBe(ticketA.id);
  });
});
