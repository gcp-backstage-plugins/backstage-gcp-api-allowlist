import { isValidElement } from 'react';
import { screen } from '@testing-library/react';
import { coreExtensionData } from '@backstage/frontend-plugin-api';
import {
  createExtensionTester,
  renderTestApp,
} from '@backstage/frontend-test-utils';
import { TestApiProvider, wrapInTestApp } from '@backstage/test-utils';
import { Route, Routes } from 'react-router-dom';
import { render } from '@testing-library/react';
import { gcpApiAllowlistApiRef } from './api/AllowlistClient';
import defaultExport, {
  GcpApiAllowlistPage,
  gcpApiAllowlistLegacyPlugin,
  gcpApiAllowlistPlugin,
} from './index';
import { mockApi, PROJECT_A } from './testing/fixtures';

describe('gcp-api-allowlist frontend plugin', () => {
  it('is the default export, with the plugin id gcp-api-allowlist', () => {
    expect(defaultExport).toBe(gcpApiAllowlistPlugin);
    expect(gcpApiAllowlistPlugin.pluginId).toBe('gcp-api-allowlist');
    expect(gcpApiAllowlistLegacyPlugin.getId()).toBe('gcp-api-allowlist');
  });

  it('serves the page at /gcp-api-allowlist in the new frontend system', async () => {
    renderTestApp({
      features: [gcpApiAllowlistPlugin],
      initialRouteEntries: ['/gcp-api-allowlist'],
      apis: [[gcpApiAllowlistApiRef, mockApi()]],
    });
    expect(
      await screen.findByRole('button', {
        name: new RegExp(PROJECT_A.displayName),
      }),
    ).toBeInTheDocument();
  });

  it('exports a routable page for the legacy frontend system', async () => {
    render(
      wrapInTestApp(
        <TestApiProvider apis={[[gcpApiAllowlistApiRef, mockApi()]]}>
          <Routes>
            <Route
              path="/gcp-api-allowlist"
              element={<GcpApiAllowlistPage />}
            />
          </Routes>
        </TestApiProvider>,
        { routeEntries: ['/gcp-api-allowlist'] },
      ),
    );
    // The legacy app registers the plugin's API factory; without it the page cannot load projects.
    expect(gcpApiAllowlistLegacyPlugin.getApis()).toHaveLength(1);
    expect(
      await screen.findByRole('button', {
        name: new RegExp(PROJECT_A.displayName),
      }),
    ).toBeInTheDocument();
  });

  // The entry of the navigation takes the page's title over the plugin's: both say the same, short enough to fit.
  it('gives the page the title of its navigation entry', () => {
    const page = createExtensionTester(
      gcpApiAllowlistPlugin.getExtension('page:gcp-api-allowlist'),
    );
    expect(page.get(coreExtensionData.title)).toBe('API allowlist');
  });

  // An app that discovers the plugin builds its navigation entry from these; without them the page is not listed.
  it('names its navigation entry: a title and an icon', () => {
    expect(gcpApiAllowlistPlugin.title).toBe('API allowlist');
    expect(isValidElement(gcpApiAllowlistPlugin.icon)).toBe(true);
  });
});
