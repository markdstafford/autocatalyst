/**
 * Application routing and provider composition.
 *
 * Routing uses `react-router-dom`'s declarative `BrowserRouter`/`Routes`/`Route`/
 * `Navigate` APIs with base `/` (see `apps/web/README.md` for the rationale):
 * normal browser history, redirects, and not-found routing without a framework
 * runtime.
 *
 * A layout route renders the persistent `ShellLayout` (sidebar, header, main,
 * footer); its child routes fill the main area. `/` redirects to `/runs`;
 * `/settings` redirects to `/settings/general`; the settings frame swaps the
 * sidebar and main area while keeping the footer. In development only, the component
 * gallery mounts at `/dev/components` outside the shell (see `dev/dev-routes.tsx`);
 * production builds omit that route so it falls through to not-found. Anything unmatched
 * renders the not-found page outside the shell. `AppRoutes` is exported separately so
 * tests can mount it under a `MemoryRouter`.
 */
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import type { ReactNode } from 'react';

import { ControlPlaneClientProvider } from './client/client-provider.js';
import { devRouteElements } from './dev/dev-routes.js';
import { ProjectsPage } from './projects/projects-page.js';
import { NotFoundPage } from './routes/not-found-page.js';
import { RunsPage } from './routes/runs-page.js';
import { useRunViews } from './runs/run-views.js';
import { AppearancePage } from './settings/appearance-page.js';
import { ConnectionPage } from './settings/connection-page.js';
import { GeneralPage } from './settings/general-page.js';
import { APPEARANCE_SETTINGS_PATH, CONNECTION_PATH, GENERAL_SETTINGS_PATH, SETTINGS_PATH } from './shell/navigation.js';
import { ShellLayout } from './shell/shell-layout.js';
import { ThemeProvider } from './theme/theme-provider.js';

export function AppRoutes(): ReactNode {
  // Memory-only edits and the unsupported-version write lock survive leaving
  // the shell for an unshelled route, but not a full page reload.
  const runViews = useRunViews();
  return (
    <Routes>
      <Route path="/" element={<Navigate to="/runs" replace />} />
      <Route element={<ShellLayout runViews={runViews} />}>
        <Route path="/runs/:runId?" element={<RunsPage />} />
        <Route path={SETTINGS_PATH} element={<Navigate to={GENERAL_SETTINGS_PATH} replace />} />
        <Route path={GENERAL_SETTINGS_PATH} element={<GeneralPage />} />
        <Route path={APPEARANCE_SETTINGS_PATH} element={<AppearancePage />} />
        <Route path={CONNECTION_PATH} element={<ConnectionPage />} />
        <Route path="/settings/projects/:projectId?" element={<ProjectsPage />} />
      </Route>
      {devRouteElements()}
      <Route path="*" element={<NotFoundPage />} />
    </Routes>
  );
}

export function App(): ReactNode {
  return (
    <ThemeProvider>
      <ControlPlaneClientProvider>
        <BrowserRouter>
          <AppRoutes />
        </BrowserRouter>
      </ControlPlaneClientProvider>
    </ThemeProvider>
  );
}
