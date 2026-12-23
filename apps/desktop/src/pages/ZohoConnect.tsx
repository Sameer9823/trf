import { useEffect, useState } from 'react';
import { useAuth } from '../lib/auth';
import { messageOf } from '../lib/api';
import { useNavigate } from 'react-router-dom';
import { Field, FieldLock } from '../components/Fields';
import type { FieldOwner } from '../components/Fields';

export function ZohoConnect() {
  const { employee, can } = useAuth();
  const navigate = useNavigate();
  const canAccess = employee && (employee.role === 'Admin' || employee.role === 'Purchase' || employee.departmentName === 'Purchase');

  const [loading, setLoading] = useState(false);
  const [connected, setConnected] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [needsReconnect, setNeedsReconnect] = useState(false);
  const [authUrl, setAuthUrl] = useState<string | null>(null);

  useEffect(() => {
    checkConnection();
  }, []);

  async function checkConnection() {
    setLoading(true);
    try {
      const res = await window.trf.request<{
        connected: boolean;
        email: string;
        connectedAt: string;
        revokedAt: string | null;
        revokedReason: string | null;
        needsReconnect: boolean;
      }>({ method: 'GET', path: '/api/pr-mail/zoho/status' });
      if (res.ok && res.data) {
        setConnected(res.data.connected);
        setNeedsReconnect(res.data.needsReconnect);
      }
    } catch (err) {
      setError(messageOf(err, 'Failed to check Zoho connection'));
    } finally {
      setLoading(false);
    }
  }

  async function initiateConnect() {
    if (!employee) return;
    setConnecting(true);
    setError(null);
    try {
      const res = await window.trf.request<{ authUrl: string; state: string }>({
        method: 'GET',
        path: '/api/pr-mail/zoho/auth-url',
      });
      if (res.ok && res.data?.authUrl) {
        setAuthUrl(res.data.authUrl);
        // Open in new window for OAuth
        const popup = window.open(res.data.authUrl, 'zoho-auth', 'width=600,height=700');
        if (!popup) {
          setError('Popup blocked. Please allow popups for this site.');
          setConnecting(false);
          return;
        }
        // Poll for completion
        const checkClosed = setInterval(() => {
          if (popup.closed) {
            clearInterval(checkClosed);
            checkConnection();
            setConnecting(false);
          }
        }, 500);
      } else {
        setError(messageOf(res.data, 'Failed to get authorization URL'));
        setConnecting(false);
      }
    } catch (err) {
      setError(messageOf(err, 'Failed to initiate Zoho connection'));
      setConnecting(false);
    }
  }

  async function disconnect() {
    if (!employee) return;
    if (!window.confirm('Are you sure you want to disconnect your Zoho mailbox?')) return;
    setError(null);
    try {
      const res = await window.trf.request({ method: 'POST', path: '/api/pr-mail/zoho/disconnect' });
      if (res.ok) {
        setConnected(false);
        setNeedsReconnect(false);
      } else {
        setError(messageOf(res.data, 'Failed to disconnect'));
      }
    } catch (err) {
      setError(messageOf(err, 'Failed to disconnect'));
    }
  }

  if (!canAccess) {
    return (
      <div className="page">
        <h1>Zoho Mail Connection</h1>
        <p className="error-text">Only Purchase department users and Admins can access this page.</p>
      </div>
    );
  }

  return (
    <div className="page page--wide">
      <div className="page__head">
        <h1>Zoho Mail Connection</h1>
        <div className="row">
          <a className="btn" href="#/prs">Back to PRs</a>
        </div>
      </div>

      {error && <p className="error-text" role="alert">{error}</p>}

      <section className="card">
        <header className="card__head">
          <h2>Mailbox Status</h2>
        </header>

        {loading ? (
          <p className="muted">Checking connection...</p>
        ) : connected ? (
          <div className="status-card status-card--connected">
            <div className="status-badge badge--ok">Connected</div>
            <p>Your Zoho mailbox is connected and ready to send PR emails.</p>
            {needsReconnect && (
              <div className="notice notice--warning">
                <p>Your Zoho access was revoked. Please reconnect.</p>
              </div>
            )}
            <div className="row" style={{ marginTop: '16px' }}>
              <button className="btn btn--danger" onClick={disconnect} disabled={loading}>
                Disconnect
              </button>
            </div>
          </div>
        ) : (
          <div className="status-card status-card--disconnected">
            <div className="status-badge badge--muted">Not Connected</div>
            <p>Connect your Zoho Mail account to send Purchase Request emails directly from the PR module.</p>
            <ul className="muted" style={{ marginTop: '8px', marginBottom: '16px' }}>
              <li>Uses Zoho's India data centre (accounts.zoho.in)</li>
              <li>Only requests minimal scopes: read account, send mail, upload attachments</li>
              <li>Your refresh token is encrypted and never leaves the server</li>
              <li>Must match your TRF email address</li>
            </ul>
            <button className="btn btn--primary" onClick={initiateConnect} disabled={connecting || loading}>
              {connecting ? 'Opening...' : 'Connect Zoho Mail'}
            </button>
          </div>
        )}

        {authUrl && (
          <div className="notice notice--info" style={{ marginTop: '16px' }}>
            <p>Opening Zoho authorization page...</p>
            <p className="muted">Complete the sign-in and consent flow in the popup window.</p>
          </div>
        )}
      </section>

      <section className="card">
        <header className="card__head">
          <h2>About Zoho Mail Integration</h2>
        </header>
        <div className="muted">
          <h4>How it works</h4>
          <ol>
            <li>Click "Connect Zoho Mail" to start the OAuth flow</li>
            <li>Sign in to your Zoho account (must be the same email as your TRF account)</li>
            <li>Grant permission to read account info, send mail, and upload attachments</li>
            <li>Once connected, you can send PR emails with PDF attachments directly from the PR module</li>
          </ol>
          <h4>Security</h4>
          <ul>
            <li>OAuth 2.0 with PKCE - no passwords stored</li>
            <li>Refresh tokens encrypted with AES-256-GCM</li>
            <li>Encryption key stored only in server environment variables</li>
            <li>Tokens never sent to the desktop app or logged</li>
          </ul>
        </div>
      </section>
    </div>
  );
}