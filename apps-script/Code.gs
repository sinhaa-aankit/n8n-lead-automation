/**
 * Sheet → Slack alert for high-value leads, for teams that keep leads in Google Sheets
 * without n8n. Same rule as the n8n workflow: budget >= threshold → one Slack message per lead.
 *
 * Setup (see apps-script/README.md):
 *   1. Extensions → Apps Script, paste this file and appsscript.json.
 *   2. Project Settings → Script properties: SLACK_WEBHOOK_URL (required),
 *      HIGH_VALUE_THRESHOLD (default 10000), SHEET_NAME (default "Leads").
 *   3. Run setup() once and accept the permissions.
 *
 * Rows written by forms, people or APIs (n8n, Zapier) are all picked up: a time-driven trigger
 * scans every 5 minutes, because onEdit does not fire for rows added through the API.
 * Each alerted row gets a timestamp in the "slack_alerted_at" column, so a row is announced
 * once, even if a run is retried or two runs overlap (a script lock prevents that too).
 */

var DEFAULTS = { HIGH_VALUE_THRESHOLD: 10000, SHEET_NAME: 'Leads' };
var ALERT_COLUMN = 'slack_alerted_at';
var MAX_ALERTS_PER_RUN = 20; // stay well inside Slack's rate limit and the 6-minute run limit

function getConfig_() {
  var props = PropertiesService.getScriptProperties();
  var url = props.getProperty('SLACK_WEBHOOK_URL');
  if (!url || url.indexOf('https://hooks.slack.com/') !== 0) {
    throw new Error('Set the SLACK_WEBHOOK_URL script property to a Slack incoming-webhook URL.');
  }
  var threshold = Number(
    props.getProperty('HIGH_VALUE_THRESHOLD') || DEFAULTS.HIGH_VALUE_THRESHOLD,
  );
  return {
    slackWebhookUrl: url,
    threshold: isFinite(threshold) ? threshold : DEFAULTS.HIGH_VALUE_THRESHOLD,
    sheetName: props.getProperty('SHEET_NAME') || DEFAULTS.SHEET_NAME,
  };
}

/** Run once: adds the alert column if missing and installs the 5-minute trigger. */
function setup() {
  var config = getConfig_();
  var sheet = SpreadsheetApp.getActive().getSheetByName(config.sheetName);
  if (!sheet) throw new Error('No sheet named "' + config.sheetName + '"');
  var header = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  if (header.indexOf(ALERT_COLUMN) === -1) {
    sheet.getRange(1, header.length + 1).setValue(ALERT_COLUMN);
  }
  ScriptApp.getProjectTriggers()
    .filter(function (t) {
      return t.getHandlerFunction() === 'alertHighValueLeads';
    })
    .forEach(function (t) {
      ScriptApp.deleteTrigger(t);
    });
  ScriptApp.newTrigger('alertHighValueLeads').timeBased().everyMinutes(5).create();
}

/** Also usable as an installable "On form submit" trigger handler. */
function alertHighValueLeads() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(30 * 1000)) return; // another run is busy; the next one will catch up
  try {
    var config = getConfig_();
    var sheet = SpreadsheetApp.getActive().getSheetByName(config.sheetName);
    if (!sheet || sheet.getLastRow() < 2) return;
    var values = sheet.getRange(1, 1, sheet.getLastRow(), sheet.getLastColumn()).getValues();
    var header = values[0];
    var alertCol = header.indexOf(ALERT_COLUMN);
    if (alertCol === -1)
      throw new Error('Run setup() first: the "' + ALERT_COLUMN + '" column is missing');

    var pending = findLeadsToAlert(header, values.slice(1), config.threshold).slice(
      0,
      MAX_ALERTS_PER_RUN,
    );
    pending.forEach(function (lead) {
      var response = UrlFetchApp.fetch(config.slackWebhookUrl, {
        method: 'post',
        contentType: 'application/json',
        payload: JSON.stringify(buildSlackMessage(lead, config.threshold)),
        muteHttpExceptions: true,
      });
      if (response.getResponseCode() >= 300) {
        // Leave the row unmarked so the next run retries it.
        console.error(
          'Slack answered ' + response.getResponseCode() + ' for row ' + lead.rowNumber,
        );
        return;
      }
      sheet.getRange(lead.rowNumber, alertCol + 1).setValue(new Date().toISOString());
      SpreadsheetApp.flush(); // record each alert at once, so a later failure cannot repeat it
    });
  } finally {
    lock.releaseLock();
  }
}

// ---- Pure helpers (no Google services): unit-tested in test/apps-script.test.js ----

/** Parses "12000", "$12,000", "12k", 12000. Returns null when it is not a number. */
function parseBudget(value) {
  if (typeof value === 'number') return isFinite(value) ? value : null;
  var raw = String(value || '')
    .trim()
    .toLowerCase()
    .replace(/[$,\s]/g, '');
  var match = /^(\d+(?:\.\d+)?)([km])?$/.exec(raw);
  if (!match) return null;
  var multiplier = match[2] === 'k' ? 1000 : match[2] === 'm' ? 1000000 : 1;
  return Math.round(Number(match[1]) * multiplier);
}

/** Rows (1-based sheet row numbers) with a budget at or above the threshold and no alert yet. */
function findLeadsToAlert(header, rows, threshold) {
  var col = {};
  header.forEach(function (name, i) {
    col[String(name).trim().toLowerCase()] = i;
  });
  if (col.budget === undefined || col.email === undefined) {
    throw new Error('The sheet needs "email" and "budget" columns');
  }
  var leads = [];
  rows.forEach(function (row, i) {
    var alertedAt = col[ALERT_COLUMN] !== undefined ? row[col[ALERT_COLUMN]] : '';
    if (alertedAt) return;
    var budget = parseBudget(row[col.budget]);
    if (budget === null || budget < threshold) return;
    var email = String(row[col.email] || '').trim();
    if (!email) return;
    leads.push({
      rowNumber: i + 2,
      name: String(row[col.name] || '').trim() || email,
      email: email,
      company: col.company !== undefined ? String(row[col.company] || '').trim() : '',
      source: col.source !== undefined ? String(row[col.source] || '').trim() : '',
      budget: budget,
    });
  });
  return leads;
}

/** The same message shape the n8n workflow sends. Slack escapes are applied to user text. */
function buildSlackMessage(lead, threshold) {
  var esc = function (s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  };
  var money = '$' + Number(lead.budget).toLocaleString('en-US');
  return {
    text:
      'High-value lead: ' +
      esc(lead.name) +
      (lead.company ? ' (' + esc(lead.company) + ')' : '') +
      ', budget ' +
      money,
    blocks: [
      { type: 'header', text: { type: 'plain_text', text: ':moneybag: New high-value lead' } },
      {
        type: 'section',
        fields: [
          { type: 'mrkdwn', text: '*Name*\n' + esc(lead.name) },
          { type: 'mrkdwn', text: '*Company*\n' + (lead.company ? esc(lead.company) : '-') },
          { type: 'mrkdwn', text: '*Budget*\n' + money },
          { type: 'mrkdwn', text: '*Email*\n' + esc(lead.email) },
        ],
      },
      {
        type: 'context',
        elements: [
          {
            type: 'mrkdwn',
            text:
              'Source: ' +
              (lead.source ? esc(lead.source) : '-') +
              ' · threshold $' +
              Number(threshold).toLocaleString('en-US') +
              ' · sheet row ' +
              lead.rowNumber,
          },
        ],
      },
    ],
  };
}
