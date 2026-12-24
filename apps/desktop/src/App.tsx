import { HashRouter, Navigate, Route, Routes } from 'react-router-dom';
import { Layout, visibleNav } from './components/Layout';
import { ErrorBoundary } from './components/ErrorBoundary';
import { ServerStatusProvider } from './lib/server-status';
import { AuthProvider, useAuth } from './lib/auth';
import { ChangePassword } from './pages/ChangePassword';
import { Assignments } from './pages/Assignments';
import { Approvals } from './pages/Approvals';
import { AuditLog } from './pages/AuditLog';
import { Analysis } from './pages/Analysis';
import { CoaPage } from './pages/Coa';
import { Dashboard } from './pages/Dashboard';
import { EmployeeDashboard } from './pages/EmployeeDashboard';
import { ArdWorkspace } from './pages/ArdWorkspace';
import { ArdEmployeeDetail } from './pages/ArdEmployeeDetail';
import { FrdWorkspace } from './pages/FrdWorkspace';
import { FrdEmployeeDetail } from './pages/FrdEmployeeDetail';
import { Employees } from './pages/Employees';
import { ReportsPage } from './pages/Reports';
import { Login } from './pages/Login';
import { SelectMember } from './pages/SelectMember';
import { Settings } from './pages/Settings';
import { TrfDetailPage } from './pages/TrfDetail';
import { TrfForm } from './pages/TrfForm';
import { TrfList } from './pages/TrfList';
import { TrfPrint } from './pages/TrfPrint';
import { PrList } from './pages/PrList';
import { PrForm } from './pages/PrForm';
import { PrDetailPage } from './pages/PrDetail';
import { PrMailPage } from './pages/PrMailPage';
import { PrPrint } from './pages/PrPrint';
import { ForgotPassword } from './pages/ForgotPassword';
import { ResetPassword } from './pages/ResetPassword';

function RequireAuth({ children }: { children: JSX.Element }) {
  const { status } = useAuth();
  if (status === 'checking') return <div className="page"><p className="muted">Checking your session…</p></div>;
  // A signed-out person is *not* redirected here. <Navigate> renders nothing at all,
  // so returning one from this component would blank the window and, because the
  // target is already the login route, would never change the URL either — the
  // login screen could never appear. Root decides what a signed-out person sees.
  return children;
}

function RequireModule({ module, children }: { module: string; children: JSX.Element }) {
  const { canAccessModule } = useAuth();
  // The server refuses regardless; this only avoids showing an empty screen.
  if (!canAccessModule(module)) return <Navigate to="/" replace />;
  return children;
}

/**
 * The landing page. Most accounts open on the main dashboard; ARD team members
 * have no dashboard, so they open on their first module instead (TRF). Deriving
 * this from visibleNav keeps the landing and the sidebar in step.
 */
function Home() {
  const { employee, canAccessModule } = useAuth();
  const nav = visibleNav(employee, canAccessModule);
  if (!nav.some((n) => n.module === 'dashboard')) {
    return <Navigate to={nav[0]?.to ?? '/trf'} replace />;
  }
  return <Dashboard />;
}

function Shell() {
  const { employee, actingEmployeeId } = useAuth();

  // A pending password change blocks the rest of the application until it is done.
  if (employee?.mustChangePassword) {
    return (
      <Routes>
        <Route path="/change-password" element={<ChangePassword />} />
        <Route path="*" element={<Navigate to="/change-password" replace />} />
      </Routes>
    );
  }

  // Shared team accounts must select a member before accessing the app.
  if (employee?.accountType === 'SHARED_TEAM' && actingEmployeeId === null) {
    return (
      <Routes>
        <Route path="/select-member" element={<SelectMember />} />
        <Route path="*" element={<Navigate to="/select-member" replace />} />
      </Routes>
    );
  }

  return (
    <Routes>
      {/* The server address must be reachable before sign-in, so Settings sits outside the shell. */}
      <Route path="/settings" element={<Settings />} />
      <Route element={<Layout />}>
        <Route index element={<Home />} />
        <Route path="trf" element={
          <RequireModule module="trf"><TrfList /></RequireModule>
        } />
        {/* Detail, create and edit live under their own paths so a TRF can be linked to directly. */}
        <Route path="trfs/new" element={
          <RequireModule module="trf"><TrfForm /></RequireModule>
        } />
         <Route path="trfs/:id" element={
          <RequireModule module="trf"><TrfDetailPage /></RequireModule>
        } />
        <Route path="trfs/:id/edit" element={
          <RequireModule module="trf"><TrfForm /></RequireModule>
        } />
        <Route path="trfs/:id/print" element={
          <RequireModule module="trf"><TrfPrint /></RequireModule>
        } />
        <Route path="prs" element={
          <RequireModule module="pr"><PrList /></RequireModule>
        } />
        <Route path="prs/new" element={
          <RequireModule module="pr"><PrForm /></RequireModule>
        } />
        <Route path="prs/:id" element={
          <RequireModule module="pr"><PrDetailPage /></RequireModule>
        } />
        <Route path="prs/:id/edit" element={
          <RequireModule module="pr"><PrForm /></RequireModule>
        } />
        <Route path="prs/:id/print" element={
          <RequireModule module="pr"><PrPrint /></RequireModule>
        } />
        <Route path="prs/:id/mail" element={
          <RequireModule module="pr"><PrMailPage /></RequireModule>
        } />
        <Route path="assignments" element={
          <RequireModule module="assignments"><Assignments /></RequireModule>
        } />
        <Route path="my-tests" element={
          <RequireModule module="ard"><ArdWorkspace /></RequireModule>
        } />
        <Route path="ard" element={
          <RequireModule module="ard"><ArdWorkspace /></RequireModule>
        } />
        <Route path="ard/employee/:id" element={
          <RequireModule module="ard"><ArdEmployeeDetail /></RequireModule>
        } />
        <Route path="frd" element={
          <RequireModule module="frd"><FrdWorkspace /></RequireModule>
        } />
        <Route path="frd/employee/:id" element={
          <RequireModule module="frd"><FrdEmployeeDetail /></RequireModule>
        } />
        <Route path="analysis" element={
          <RequireModule module="analysis"><Analysis /></RequireModule>
        } />
        <Route path="coa" element={
          <RequireModule module="coa"><CoaPage /></RequireModule>
        } />
        <Route path="employees" element={
          <RequireModule module="employees"><Employees /></RequireModule>
        } />
        <Route path="approvals" element={
          <RequireModule module="approvals"><Approvals /></RequireModule>
        } />
        <Route path="reports" element={<ReportsPage />} />
        <Route path="audit" element={<AuditLog />} />
      </Route>
    </Routes>
  );
}

function Root() {
  const { status } = useAuth();
  if (status === 'signed-out') {
    return (
      <Routes>
        <Route path="/login" element={<Login />} />
        <Route path="/select-member" element={<SelectMember />} />
        <Route path="/forgot-password" element={<ForgotPassword />} />
        <Route path="/reset-password" element={<ResetPassword />} />
        <Route path="/settings" element={<Settings />} />
        <Route path="*" element={<Navigate to="/login" replace />} />
      </Routes>
    );
  }
  return (
    <Routes>
      <Route path="/login" element={<Navigate to="/" replace />} />
      <Route path="/forgot-password" element={<Navigate to="/" replace />} />
      <Route path="/reset-password" element={<Navigate to="/" replace />} />
      <Route path="/select-member" element={<SelectMember />} />
      <Route path="*" element={<Shell />} />
    </Routes>
  );
}

export function App() {
  return (
    <ServerStatusProvider>
      <AuthProvider>
        <HashRouter>
          <RequireAuth>
            <ErrorBoundary>
              <Root />
            </ErrorBoundary>
          </RequireAuth>
        </HashRouter>
      </AuthProvider>
    </ServerStatusProvider>
  );
}
