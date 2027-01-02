import { useEffect, useState, type FormEvent } from 'react';
import {
  formatConnectionKindLabel,
  formatConnectionOrigin,
  isPlexConnected,
  type PlexCatalogControllerState,
} from '../../app/usePlexCatalog';
import styles from './PlexConnectionPanel.module.css';

export interface PlexConnectionPanelProps {
  readonly plex: PlexCatalogControllerState;
}

export function PlexConnectionPanel({ plex }: PlexConnectionPanelProps) {
  const { connectionState, pinChallenge, servers, libraries, isConnecting, isLoadingConnection } =
    plex;
  const connected = isPlexConnected(connectionState);
  const signedIn = connectionState?.authStatus === 'signed-in';

  const [settingsOpen, setSettingsOpen] = useState(false);
  const [customUrlInput, setCustomUrlInput] = useState(connectionState?.customServerUrl ?? '');
  const [manualUrl, setManualUrl] = useState('');
  const [manualToken, setManualToken] = useState('');

  useEffect(() => {
    setCustomUrlInput(connectionState?.customServerUrl ?? '');
  }, [connectionState?.customServerUrl]);

  const showSettings =
    !connected || settingsOpen || Boolean(connectionState?.relayApprovalRequired);

  const handleSaveCustomUrl = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = customUrlInput.trim();
    void plex.setCustomServerUrl(trimmed ? trimmed : null);
  };

  const handleManualConnect = async (e: FormEvent) => {
    e.preventDefault();
    const ok = await plex.connectManual(manualUrl, manualToken);
    if (ok) {
      setManualToken('');
      setSettingsOpen(false);
    }
  };

  const displayError = plex.error ?? connectionState?.lastError ?? null;
  const originLabel = formatConnectionOrigin(connectionState);

  return (
    <section className={styles.panel} aria-label="Plex connection">
      <div className={styles.statusBar}>
        <div className={styles.statusLeft}>
          <span
            className={`${styles.pill} ${
              connected
                ? connectionState?.connectionKind === 'relay'
                  ? styles.pillWarning
                  : styles.pillConnected
                : styles.pill
            }`}
          >
            {isLoadingConnection
              ? 'Checking Plex…'
              : connected
                ? formatConnectionKindLabel(connectionState?.connectionKind ?? null)
                : signedIn
                  ? 'Not Connected'
                  : 'Signed Out'}
          </span>

          {connected && connectionState?.selectedServerName && (
            <span className={styles.metaText}>{connectionState.selectedServerName}</span>
          )}
          {connectionState?.accountName && (
            <span className={styles.muted}>({connectionState.accountName})</span>
          )}

          {connected && libraries.length > 0 && (
            <select
              aria-label="Plex music library"
              className={styles.select}
              value={connectionState?.selectedLibraryId ?? ''}
              onChange={(e) => void plex.selectLibrary(e.target.value)}
              disabled={isConnecting}
            >
              {libraries.map((lib) => (
                <option key={lib.sectionId} value={lib.sectionId}>
                  {lib.title}
                </option>
              ))}
            </select>
          )}
        </div>

        <div className={styles.statusActions}>
          {connected && (
            <button
              type="button"
              className={styles.btn}
              onClick={() => setSettingsOpen((open) => !open)}
            >
              {showSettings ? 'Hide Settings' : 'Connection Settings'}
            </button>
          )}
          {signedIn && (
            <button
              type="button"
              className={`${styles.btn} ${styles.btnDanger}`}
              onClick={() => void plex.disconnect()}
              disabled={isConnecting}
            >
              Disconnect
            </button>
          )}
        </div>
      </div>

      {connected && connectionState?.activeBaseUrl && originLabel && (
        <div className={styles.originRow}>
          <span>Connected to</span>
          <code className={styles.activeUrl} title={connectionState.activeBaseUrl}>
            {connectionState.activeBaseUrl}
          </code>
          <span>· {originLabel}</span>
        </div>
      )}

      {displayError && !connectionState?.relayApprovalRequired && (
        <div className={`${styles.banner} ${styles.bannerError}`} role="alert">
          <span>{displayError}</span>
          {plex.error && (
            <button type="button" className={styles.btn} onClick={plex.clearError}>
              Dismiss
            </button>
          )}
        </div>
      )}

      {connectionState?.relayApprovalRequired && (
        <div className={`${styles.banner} ${styles.bannerWarning}`} role="alert">
          <span>
            Only <strong>Plex Relay</strong> is reachable. Relay traffic is heavily throttled (~1–2
            Mbps), so lossless audio downloads will be slow. Approve explicitly to continue over
            Relay, or configure a Tailscale / LAN URL below.
          </span>
          <button
            type="button"
            className={`${styles.btn} ${styles.btnWarning}`}
            onClick={() => void plex.setAllowRelay(true)}
            disabled={isConnecting}
          >
            Approve Plex Relay
          </button>
        </div>
      )}

      {showSettings && (
        <div className={styles.settingsGrid}>
          {!signedIn && (
            <div className={styles.fieldGroup}>
              <span className={styles.fieldLabel}>Plex Account (PIN OAuth)</span>
              {pinChallenge ? (
                <div className={`${styles.banner} ${styles.bannerInfo}`}>
                  <div className={styles.pinRow}>
                    <span>Waiting for browser sign-in…</span>
                    <span className={styles.pinCode}>{pinChallenge.code}</span>
                    <a
                      href={pinChallenge.authUrl}
                      target="_blank"
                      rel="noreferrer"
                      className={styles.link}
                    >
                      Open sign-in page
                    </a>
                  </div>
                  <button type="button" className={styles.btn} onClick={plex.cancelPinAuth}>
                    Cancel
                  </button>
                </div>
              ) : (
                <div className={styles.fieldRow}>
                  <button
                    type="button"
                    className={`${styles.btn} ${styles.btnPrimary}`}
                    onClick={() => void plex.startPinAuth()}
                    disabled={isConnecting}
                  >
                    Sign in with Plex
                  </button>
                  <span className={styles.muted}>
                    Opens plex.tv in your browser. Tokens are stored locally with owner-only (0600)
                    permissions.
                  </span>
                </div>
              )}
            </div>
          )}

          {signedIn && servers.length > 0 && (
            <div className={styles.fieldGroup}>
              <label htmlFor="plex-server-select" className={styles.fieldLabel}>
                Plex Server
              </label>
              <div className={styles.fieldRow}>
                <select
                  id="plex-server-select"
                  className={styles.select}
                  value={connectionState?.selectedServerId ?? ''}
                  onChange={(e) => void plex.selectServer(e.target.value)}
                  disabled={isConnecting}
                >
                  {servers.map((srv) => (
                    <option key={srv.clientIdentifier} value={srv.clientIdentifier}>
                      {srv.name}
                      {srv.owned ? '' : ' (shared)'}
                    </option>
                  ))}
                </select>
                {connectionState?.allowRelay && (
                  <button
                    type="button"
                    className={styles.btn}
                    onClick={() => void plex.setAllowRelay(false)}
                    disabled={isConnecting}
                  >
                    Disable Relay
                  </button>
                )}
              </div>
            </div>
          )}

          <form className={styles.fieldGroup} onSubmit={handleSaveCustomUrl}>
            <label htmlFor="plex-custom-url" className={styles.fieldLabel}>
              Server URL (Tailscale / LAN — probed first)
            </label>
            <div className={styles.fieldRow}>
              <input
                id="plex-custom-url"
                type="url"
                className={styles.input}
                placeholder="http://plex.tanners.joekearney.co.uk:32400 or http://100.x.y.z:32400"
                value={customUrlInput}
                onChange={(e) => setCustomUrlInput(e.target.value)}
                disabled={isConnecting}
              />
              <button type="submit" className={styles.btn} disabled={isConnecting}>
                Save URL
              </button>
              {connectionState?.customServerUrl && (
                <button
                  type="button"
                  className={styles.btn}
                  onClick={() => void plex.setCustomServerUrl(null)}
                  disabled={isConnecting}
                >
                  Clear
                </button>
              )}
            </div>
            <span className={styles.muted}>
              {connected && !connectionState?.customServerUrl
                ? 'No custom URL set — currently using an address auto-discovered from your Plex account (plex.tv). Enter a Tailscale or LAN URL above to override it.'
                : 'Probed before plex.tv discovered addresses. Use your Tailscale IP/MagicDNS or LAN hostname.'}
            </span>
          </form>

          {!signedIn && (
            <details className={styles.manualDetails}>
              <summary className={styles.manualSummary}>
                Manual Server URL &amp; Token (offline / no plex.tv)
              </summary>
              <form className={styles.manualBody} onSubmit={(e) => void handleManualConnect(e)}>
                <div className={styles.fieldRow}>
                  <input
                    type="url"
                    aria-label="Manual Plex server URL"
                    className={styles.input}
                    placeholder="http://gen10:32400"
                    value={manualUrl}
                    onChange={(e) => setManualUrl(e.target.value)}
                    required
                  />
                  <input
                    type="password"
                    aria-label="Manual X-Plex-Token"
                    className={styles.input}
                    placeholder="X-Plex-Token"
                    value={manualToken}
                    onChange={(e) => setManualToken(e.target.value)}
                    required
                  />
                  <button
                    type="submit"
                    className={`${styles.btn} ${styles.btnPrimary}`}
                    disabled={isConnecting || !manualUrl.trim() || !manualToken.trim()}
                  >
                    Connect
                  </button>
                </div>
              </form>
            </details>
          )}
        </div>
      )}
    </section>
  );
}
