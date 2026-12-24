// extensions/data-exporter/server/methods.export.js
//
// Snapshot fetch for the Clinical Scenario exporter. Exports want snapshot
// semantics, not live pub/sub: deployments routinely run with
// settings.private.fhir.autopublishSubscriptions = false (no autopublish.*
// publications exist at all), and even when enabled those publications clamp
// at settings.public.defaults.subscriptionLimit (default 1000) — a silent
// truncation an export must never inherit.
//
// PHI posture: patient-scoped (compartment) collections are refused here —
// the exporter reads those from the client cache, which is fed only by the
// patient-filtered publications. This method serves structural/terminology/
// administrative collections wholesale to authenticated users.
import { Meteor } from 'meteor/meteor';
import { get } from 'lodash';

const log = (Meteor.Logger ? Meteor.Logger.for('data-exporter') : console);

// Mirrors the PATIENT_SCOPED_RESOURCES set in server/publications/autopublish.js
// (literal copy by package convention — see data-importer's methods.warehouse.js).
const PATIENT_SCOPED_COLLECTIONS = [
  'AllergyIntolerances', 'Appointments', 'BodyStructures', 'CarePlans',
  'CareTeams', 'ClinicalImpressions', 'Communications', 'Compositions',
  'Conditions', 'Consents', 'DetectedIssues', 'DiagnosticReports',
  'DocumentReferences', 'Encounters', 'ExplanationOfBenefits', 'Goals',
  'Immunizations', 'ImagingStudies', 'MedicationAdministrations',
  'MedicationRequests', 'MedicationStatements', 'MolecularSequences',
  'NutritionIntakes', 'NutritionOrders', 'Observations', 'Procedures',
  'QuestionnaireResponses', 'RiskAssessments', 'Schedules',
  'ServiceRequests', 'Specimens', 'SupplyDeliveries', 'SupplyRequests',
  'Tasks'
];

// Collections that are structural in the main but whose documents CAN point at
// a patient. Only the unlinked documents are served: Mongo's `field: null`
// matches a missing or null field, so anything carrying a patient/subject
// element at all (even an empty one) is withheld.
const UNLINKED_ONLY = { patient: null, subject: null };
const PATIENT_LINK_FILTERS = {
  Devices: UNLINKED_ONLY,
  CrewedVehicles: UNLINKED_ONLY   // @orbital — Device-shaped documents
};

// CareCommons assessment 2026-12-23 (P0-3 / CC3-1): this method used a DENYLIST
// (PATIENT_SCOPED_COLLECTIONS) and so served every collection NOT on it —
// including Patients, ServerConfiguration (holds the x509 key), OAuthClients
// and AuditEvents — wholesale to any signed-in account. Replaced with a strict
// ALLOWLIST of non-PHI terminology / definitional / administrative collections;
// anything else (patient-compartment, secrets, identity) is refused. The method
// is additionally gated to clinicians/administrators and audited.
const EXPORTABLE_COLLECTIONS = [
  // Terminology & definitional (no PHI)
  'CodeSystems', 'ValueSets', 'ConceptMaps', 'NamingSystems',
  'StructureDefinitions', 'SearchParameters', 'Libraries',
  'PlanDefinitions', 'ActivityDefinitions', 'Questionnaires', 'Measures',
  'Medications', 'Substances',
  // Administrative directory (no patient data)
  'Locations', 'Organizations', 'HealthcareServices', 'Endpoints',
  'Practitioners', 'PractitionerRoles', 'InsurancePlans', 'OrganizationAffiliations'
];

const DEFAULT_LIMIT = 5000;
const MAX_LIMIT = 20000;

Meteor.ServerMethods.define('exportData.fetchCollection', {
  description: 'Snapshot-fetch a non-PHI (terminology/definitional/administrative) collection for the Clinical Scenario exporter',
  requireAuth: true,
  allow: 'clinician',
  phi: false
}, async function(params, context) {
  const collectionName = String(get(params, 'collectionName', '')).trim();
  if (!collectionName || !/^[A-Za-z]+$/.test(collectionName)) {
    throw new Meteor.Error('invalid-collection', 'collectionName must be a plain collection name');
  }
  if (EXPORTABLE_COLLECTIONS.indexOf(collectionName) === -1) {
    // Fail closed: only the explicit non-PHI allowlist may be snapshot-fetched.
    // Patient-compartment, identity and secret collections are never exportable.
    throw new Meteor.Error('not-exportable',
      collectionName + ' is not an exportable collection. Only non-PHI terminology, definitional and ' +
      'administrative collections may be snapshot-fetched here.');
  }

  const collection = get(global, 'Collections.' + collectionName) ||
    get(Meteor, 'Collections.' + collectionName);
  if (!collection || typeof collection.find !== 'function') {
    throw new Meteor.Error('collection-not-found', 'No server collection named ' + collectionName);
  }

  const requested = Number(get(params, 'limit', DEFAULT_LIMIT)) || DEFAULT_LIMIT;
  const limit = Math.min(Math.max(requested, 1), MAX_LIMIT);

  const selector = PATIENT_LINK_FILTERS[collectionName] || {};
  const resources = await collection.find(selector, { limit: limit }).fetchAsync();
  const total = await collection.find(selector).countAsync();
  const truncated = total > resources.length;

  let withheld = 0;
  if (PATIENT_LINK_FILTERS[collectionName]) {
    withheld = (await collection.find({}).countAsync()) - total;
    if (withheld > 0) {
      log.info('exportData.fetchCollection withheld patient-linked documents', { collectionName, withheld });
    } else {
      log.debug('exportData.fetchCollection found no patient-linked documents', { collectionName });
    }
  }

  if (truncated) {
    log.warn('exportData.fetchCollection truncated', { collectionName, total, returned: resources.length, limit });
  }
  log.info('exportData.fetchCollection', { collectionName, returned: resources.length, total, userId: get(context, 'userId', null) });

  // Record the bulk export (clinician/admin reaching a wide, non-patient dataset).
  const access = get(Meteor, 'MethodAccess');
  if (access && typeof access.audit === 'function') {
    await access.audit(context, {
      method: 'exportData.fetchCollection', action: 'read', resourceType: collectionName,
      count: resources.length, description: 'Clinical-scenario snapshot export of a non-PHI collection'
    });
  }

  return { resources: resources, total: total, truncated: truncated, withheld: withheld };
});
