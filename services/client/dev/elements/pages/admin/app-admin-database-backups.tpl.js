import { html, css } from 'lit';
import adminDatabaseHeader from '@ucd-lib/pgfarm-client/elements/templates/admin-database-header.js';
import '@ucd-lib/pgfarm-client/elements/components/admin-database-subnav/admin-database-subnav.js';

export function styles() {
  const elementStyles = css`
    app-admin-database-backups {
      display: block;
    }
    app-admin-database-backups h2 {
      color: var(--ucd-blue, #022851);
    }
    app-admin-database-backups section {
      margin-bottom: var(--spacer--large, 2rem);
    }
    app-admin-database-backups .panel {
      padding: 1rem;
      border: 1px solid var(--ucd-blue-60, #B0D0ED);
      background-color: var(--ucd-blue-10, #F7FAFD);
      margin-bottom: 1rem;
    }
    app-admin-database-backups .status-grid {
      display: grid;
      grid-template-columns: max-content 1fr;
      gap: .5rem 1.5rem;
      margin-bottom: 1rem;
    }
    app-admin-database-backups .status-grid .label {
      font-weight: 700;
    }
    app-admin-database-backups .break {
      word-break: break-all;
    }
    app-admin-database-backups .status-COMPLETED {
      color: var(--farmers-market, #266041);
    }
    app-admin-database-backups .status-FAILED {
      color: var(--double-decker, #c10230);
    }
    app-admin-database-backups .status-SKIPPED {
      color: var(--sunflower, #b28c00);
    }
    app-admin-database-backups .status-RUNNING {
      color: var(--ucd-blue-80, #13639E);
    }
    app-admin-database-backups .error-text {
      color: var(--double-decker, #c10230);
      margin-bottom: 1rem;
    }
    app-admin-database-backups .inline-docs {
      margin-top: 1rem;
      padding: 1rem;
      border-left: 4px solid var(--ucd-gold, #ffbf00);
      background-color: var(--ucd-gold-30, #FFF9E6);
    }
    app-admin-database-backups .inline-docs ol {
      margin-bottom: 0;
    }
    app-admin-database-backups .sa {
      display: flex;
      align-items: center;
      gap: .5rem;
      flex-wrap: wrap;
    }
    app-admin-database-backups table {
      width: 100%;
    }
    app-admin-database-backups .test-result {
      margin-bottom: 1rem;
      padding: .75rem 1rem;
      border-left: 4px solid var(--farmers-market, #266041);
      background-color: var(--farmers-market-10, #F3F8F5);
    }
    app-admin-database-backups .test-result.failed {
      border-left-color: var(--double-decker, #c10230);
      background-color: var(--double-decker-10, #FCF2F4);
    }
    app-admin-database-backups .test-result ul {
      margin: .5rem 0 0 0;
    }
    app-admin-database-backups .form-buttons {
      display: flex;
      gap: 1rem;
      flex-wrap: wrap;
    }
    app-admin-database-backups .link-button {
      background: none;
      border: none;
      padding: 0;
      color: var(--ucd-blue-80, #13639E);
      text-decoration: underline;
      cursor: pointer;
      font: inherit;
    }
    app-admin-database-backups .history-message {
      font-size: .875rem;
      color: var(--black-60, #666);
    }
  `;

  return [elementStyles];
}

export function render() {
  const db = this.dataCtl?.db;
  const status = this.dataCtl?.backupStatus || {};
  const config = this.backupConfig;
  return html`
    ${adminDatabaseHeader(db)}
    <div class='l-basic l-container'>
      <div class='l-sidebar-first'>
        <admin-database-subnav></admin-database-subnav>
      </div>
      <div class='l-content'>
        <h2>Backups</h2>
        <p>
          Backups include every database and user role on instance <strong>${this.instanceName}</strong>.
          These settings apply to <strong>all databases</strong> on the instance.
          For more information, see the <a href="/docs/database-backups">backup documentation</a>
          and <a href="/docs/database-backups#backup-strategies">choosing a backup strategy</a>.
        </p>

        ${renderStatus.call(this, status, config)}
        ${renderLocationForm.call(this, config)}
        ${renderHistory.call(this, status)}
        ${renderRestore.call(this)}
      </div>
    </div>
`;}

/**
 * @description Render the last backup status panel and backup now button
 * @param {Object} status - backup status
 * @param {Object} config - backup config
 * @returns {TemplateResult}
 */
function renderStatus(status, config) {
  const last = status.lastBackup;
  const attempt = status.lastAttempt;
  const showAttempt = attempt && attempt.type === 'BACKUP' && attempt.status !== 'COMPLETED';
  const userBackup = this.userBackup;
  const backupDisabled = this.backingUp || this.isRunning || !userBackup.allowed;

  return html`
    <section>
      <div class='panel'>
        <div class='status-grid'>
          <div class='label'>Last backup</div>
          <div>${last ? this.formatDate(last.completedAt) : 'Never'}</div>

          <div class='label'>Backup location</div>
          <div class='break'>
            ${config.isCustom ? html`
              ${config.root} <em>(custom)</em>
              <button class='link-button' ?disabled=${this.testing} @click=${() => this._onTestAccessClick({saved: true})}>
                ${this.testing ? 'Testing access...' : 'Test access'}
              </button>
            ` : html`PG Farm backup storage`}
          </div>

          ${last?.dbSizeBytes ? html`
            <div class='label'>Size</div>
            <div>${this.formatBytes(last.dbSizeBytes)} database${last.dumpSizeBytes ? html`, ${this.formatBytes(last.dumpSizeBytes)} backup` : ''}</div>
          ` : ''}

          ${showAttempt ? html`
            <div class='label'>Last attempt</div>
            <div>
              <span class='status-${attempt.status}'>${attempt.status}</span> ${this.formatDate(attempt.startedAt)}
              ${attempt.message ? html`<div class='history-message'>${attempt.message}</div>` : ''}
            </div>
          ` : ''}

          <div class='label'>Schedule</div>
          <div>
            Monthly${config.isCustom ? '' : html`, instances up to ${config.maxSizeGb}GB. The last ${config.retentionMonths} monthly backups are kept`}.
          </div>
        </div>

        ${this.isRunning ? html`
          <p class='status-RUNNING'>
            A ${status.running[0].type.toLowerCase()} is currently running, started ${this.formatDate(status.running[0].startedAt)}
            (${this.formatElapsed(status.running[0].startedAt)} ago). This page will update when it finishes.
          </p>
        ` : ''}

        ${config.isCustom && this.testResult?.gcsPath === config.gcsPath ? renderTestResult.call(this) : ''}

        <button class='btn btn--primary' ?disabled=${backupDisabled} @click=${this._onBackupClick}>
          ${this.backingUp ? 'Starting Backup...' : 'Back Up Now'}
        </button>
        ${userBackup.rateLimited ? html`
          <p class='caption'>
            ${userBackup.allowed ?
              html`On demand backups are limited to one per day.` :
              html`On demand backups are limited to one per day. The next backup is available after ${this.formatDate(userBackup.nextAllowedAt)}.`}
            Please contact the PG Farm administrators if you need an additional backup or a restore.
          </p>
        ` : ''}
      </div>
    </section>
  `;
}

/**
 * @description Render the backup location form with inline custom bucket docs
 * @param {Object} config - backup config
 * @returns {TemplateResult}
 */
function renderLocationForm(config) {
  const custom = this.locationType === 'custom';
  return html`
    <section>
      <h3>Backup Location</h3>
      <form @submit=${this._onLocationSubmit}>
        <ul class="list--reset radio">
          <li>
            <input
              id=${this.idGen.get('location-default')}
              type='radio'
              name='location-type'
              .checked=${!custom}
              @change=${() => { this.locationType = 'default'; this.locationError = ''; }}>
            <label for=${this.idGen.get('location-default')}>
              PG Farm backup storage (instances up to ${config.maxSizeGb || window.APP_CONFIG?.backup?.maxSizeGb || 50}GB)
            </label>
          </li>
          <li>
            <input
              id=${this.idGen.get('location-custom')}
              type='radio'
              name='location-type'
              .checked=${custom}
              @change=${() => { this.locationType = 'custom'; this.locationError = ''; }}>
            <label for=${this.idGen.get('location-custom')}>
              My own Google Cloud Storage bucket (no size limit)
            </label>
          </li>
        </ul>

        <div ?hidden=${!custom}>
          <div class='field-container'>
            <label for=${this.idGen.get('gcs-path')}>Bucket and path</label>
            <div class='field-description'>
              Example: <code>gs://my-lab-backups/pgfarm</code>.  Backups are written to
              <code>&lt;path&gt;/${this.orgName}/${this.instanceName}/&lt;YYYY-MM&gt;/</code>
            </div>
            <input
              id=${this.idGen.get('gcs-path')}
              placeholder='gs://bucket-name/path'
              .value=${this.gcsPath}
              @input=${e => { this.gcsPath = e.target.value; this.testResult = null; }}>
          </div>

          <div class='inline-docs'>
            <strong>Before saving, set up your bucket:</strong>
            <ol>
              <li>The bucket must be in the <strong>${this.region}</strong> region. Buckets in other regions will be rejected.</li>
              <li>
                Grant the PG Farm backup service account the <strong>Storage Object Admin</strong>
                and <strong>Storage Legacy Bucket Reader</strong> roles on the bucket:
                <div class='sa'>
                  <code>${this.serviceAccount}</code>
                  <app-icon-button icon='fa.solid.copy' basic @click=${this._onCopyServiceAccount}></app-icon-button>
                </div>
              </li>
              <li>
                PG Farm does not delete backups from your bucket. A backup run in the same month overwrites that
                month's backup. Use bucket lifecycle rules to remove old backups.
              </li>
            </ol>
            <p class='caption'>
              Use <strong>Test Access</strong> to check the bucket without saving. Access and region are also verified when you save. See
              <a href="/docs/database-backups#custom-backup-location">custom backup location</a> for step by step instructions.
            </p>
          </div>
        </div>

        <div class='error-text' ?hidden=${!this.locationError}>${this.locationError}</div>
        ${custom && this.testResult && this.testResult.gcsPath === this.gcsPath.trim() ? renderTestResult.call(this) : ''}

        <div class='form-buttons'>
          <button type='submit' class='btn btn--primary' ?disabled=${this.saving || this.testing}>
            ${this.saving ? (custom ? 'Verifying Bucket Access...' : 'Saving...') : 'Save Backup Location'}
          </button>
          ${custom ? html`
            <button type='button' class='btn btn--invert' ?disabled=${this.saving || this.testing} @click=${() => this._onTestAccessClick()}>
              ${this.testing ? 'Testing Access...' : 'Test Access'}
            </button>
          ` : ''}
        </div>
      </form>
    </section>
  `;
}

/**
 * @description Render recent backup/restore history
 * @param {Object} status - backup status
 * @returns {TemplateResult}
 */
function renderHistory(status) {
  const history = status.history || [];
  if ( !history.length ) return html``;

  return html`
    <section>
      <h3>Recent Activity</h3>
      <div class='responsive-table'>
        <table>
          <thead>
            <tr>
              <th>Started</th>
              <th>Type</th>
              <th>Status</th>
              <th>Requested By</th>
              <th>Size</th>
            </tr>
          </thead>
          <tbody>
            ${history.map(r => html`
              <tr>
                <td>${this.formatDate(r.startedAt)}</td>
                <td>${r.type === 'BACKUP' && r.period === 'archive' ? 'ARCHIVE' : r.type}</td>
                <td>
                  <span class='status-${r.status}'>${r.status}</span>
                  ${r.message ? html`<div class='history-message'>${r.message}</div>` : ''}
                </td>
                <td>${r.trigger === 'CRON' ? 'Monthly schedule' : (r.requestedBy || '')}</td>
                <td>${this.formatBytes(r.dbSizeBytes)}</td>
              </tr>
            `)}
          </tbody>
        </table>
      </div>
    </section>
  `;
}

/**
 * @description Render the result of a custom backup location access test
 * @returns {TemplateResult}
 */
function renderTestResult() {
  const r = this.testResult;
  if ( !r ) return html``;
  if ( !r.ok ) {
    return html`
      <div class='test-result failed'>
        <strong>PG Farm can not use ${r.gcsPath}</strong>
        <div>${r.message}</div>
      </div>
    `;
  }
  return html`
    <div class='test-result'>
      <strong>PG Farm can use ${r.gcsPath}</strong>
      <ul>
        ${(r.checks || []).map(check => html`<li>${check}</li>`)}
      </ul>
    </div>
  `;
}

/**
 * @description Render the restore section.  Restores are run by the PG Farm administrators.
 * @returns {TemplateResult}
 */
function renderRestore() {
  return html`
    <section>
      <h3>Restoring a Backup</h3>
      <p>
        Restores are run by the PG Farm administrators. To request one, <a href="/contact">contact PG Farm</a>
        with the organization (<strong>${this.orgName}</strong>), the instance (<strong>${this.instanceName}</strong>)
        and the month you want to restore. If you don't give a month, the most recent successful backup is used.
      </p>
      <p>
        <strong>A restore replaces all data on the instance</strong>, for every database on it. Any changes made
        after the backup are lost, and the instance is unavailable while the restore runs.
      </p>
      <p>
        You can also restore backup files yourself, for example a single table or a copy on your own computer.
        See <a href="/docs/database-backups#restoring-a-backup">restoring a backup</a>.
      </p>
    </section>
  `;
}
