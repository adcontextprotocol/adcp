#!/usr/bin/env node
/**
 * Example data validation tests
 * Validates that example data from documentation matches the schemas
 */

const fs = require('fs');
const path = require('path');
const Ajv = require('ajv');
const addFormats = require('ajv-formats');
const { generatedSchemaDocuments, readSchemaFile } = require('../scripts/task-responses.cjs');

const SCHEMA_BASE_DIR = path.join(__dirname, '../static/schemas/source');

// Initialize AJV with formats
const ajv = new Ajv({
  allErrors: true,
  verbose: true,
  strict: false,
  discriminator: true
});
addFormats(ajv);

// Schema loader for resolving $ref
async function loadExternalSchema(uri) {
  if (uri.startsWith('/schemas/')) {
    const schemaPath = path.join(SCHEMA_BASE_DIR, uri.replace('/schemas/', ''));
    try {
      return readSchemaFile(schemaPath);
    } catch (error) {
      throw new Error(`Failed to load referenced schema ${uri}: ${error.message}`);
    }
  }
  throw new Error(`Cannot load external schema: ${uri}`);
}

// Load all schemas with async compilation
const schemas = {};
async function loadSchemas(dir) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });

  for (const entry of entries) {
    const itemPath = path.join(dir, entry.name);

    if (entry.isDirectory()) {
      await loadSchemas(itemPath);
    } else if (entry.name.endsWith('.json') && entry.name !== 'index.json') {
      try {
        const schema = JSON.parse(fs.readFileSync(itemPath, 'utf8'));
        if (schema.$id) {
          // Create a fresh AJV instance for each schema to avoid conflicts
          const schemaAjv = new Ajv({
            allErrors: true,
            verbose: true,
            strict: false,
            discriminator: true,
            loadSchema: loadExternalSchema
          });
          addFormats(schemaAjv);

          schemas[schema.$id] = await schemaAjv.compileAsync(schema);
        }
      } catch (error) {
        console.error(`Failed to load schema ${itemPath}: ${error.message}`);
      }
    }
  }
}

let totalTests = 0;
let passedTests = 0;
let failedTests = 0;

function log(message, type = 'info') {
  const colors = {
    info: '\x1b[0m',
    success: '\x1b[32m',
    error: '\x1b[31m',
    warning: '\x1b[33m'
  };
  console.log(`${colors[type]}${message}\x1b[0m`);
}

function test(description, testFn) {
  totalTests++;
  try {
    const result = testFn();
    if (result === true || result === undefined) {
      log(`✅ ${description}`, 'success');
      passedTests++;
    } else {
      log(`❌ ${description}: ${result}`, 'error');
      failedTests++;
    }
  } catch (error) {
    log(`❌ ${description}: ${error.message}`, 'error');
    failedTests++;
  }
}

function validateAgainstSchema(data, schemaId, dataDescription) {
  const validator = schemas[schemaId];
  if (!validator) {
    throw new Error(`Schema not found: ${schemaId}`);
  }
  
  const isValid = validator(data);
  if (!isValid) {
    const errors = validator.errors.map(err => 
      `${err.instancePath || 'root'}: ${err.message}`
    ).join('; ');
    return `${dataDescription} - Validation errors: ${errors}`;
  }
  
  return true;
}

// Example data from documentation
const exampleData = {
  // Core data models
  product: {
    "product_id": "ctv_sports_premium",
    "name": "CTV Sports Premium",
    "description": "Premium CTV inventory on sports content",
    "publisher_properties": [{ "publisher_domain": "sportsnetwork.com", "selection_type": "all" }],
    "format_options": [{ "format_kind": "video_hosted", "params": { "aspect_ratio": "16:9", "duration_ms_exact": 30000 } }],
    "delivery_type": "guaranteed",
    "pricing_options": [{ "pricing_option_id": "cpm_fixed", "pricing_model": "cpm", "price": 45.00, "currency": "USD" }],
    "reporting_capabilities": {
      "available_reporting_frequencies": ["daily"],
      "expected_delay_minutes": 60,
      "timezone": "America/New_York",
      "supports_webhooks": false,
      "available_metrics": ["impressions", "spend", "clicks"],
      "date_range_support": "date_range"
    }
  },
  
  mediaBuy: {
    "media_buy_id": "mb_12345",
    "status": "active",
    "confirmed_at": "2026-05-27T09:00:00Z",
    "revision": 1,
    "total_budget": 50000,
    "packages": []
  },
  
  package: {
    "package_id": "pkg_ctv_001",
    "status": "active"
  },
  
  creativeAsset: {
    "creative_id": "hero_video_30s",
    "name": "Nova Motors Launch Hero 30s",
    "format_id": { "agent_url": "https://creative.example.com", "id": "video_16x9_30s" },
    "assets": {
      "main_video": {
        "asset_type": "video",
        "url": "https://cdn.example.com/hero_30s.mp4",
        "width": 1920,
        "height": 1080,
        "duration_ms": 30000
      }
    }
  },
  
  targeting: {
    "geo_countries": ["US"],
    "geo_metros_exclude": [
      { "system": "nielsen_dma", "values": ["602"] }
    ]
  },
  
  budget: {
    "total": 50000,
    "currency": "USD",
    "pacing": "even"
  },
  
  frequencyCap: {
    "suppress": { "interval": 1, "unit": "days" }
  },
  
  format: {
    "format_id": { "agent_url": "https://creative.example.com", "id": "video_standard_30s" },
    "name": "Standard Video - 30 seconds"
  },
  
  outcome_measurement: {
    "type": "incremental_sales_lift",
    "attribution": "deterministic_purchase",
    "reporting": "weekly_dashboard"
  },
  
  creativePolicy: {
    "co_branding": "optional",
    "landing_page": "any",
    "templates_available": true
  },
  
  error: {
    "code": "INVALID_REQUEST",
    "message": "Missing required field"
  },
  
  response: {
    "message": "Operation completed successfully"
  },
  
  // Request/Response examples
  getProductsRequest: {
    "idempotency_key": "550e8400-e29b-41d4-a716-446655440000",
    "buying_mode": "brief",
    "brief": "Nova Motors EV launch - Premium video inventory for sports fans"
  },
  
  getProductsResponse: {
    "status": "completed",
    "cache_scope": "public",
    "products": [
      {
        "product_id": "ctv_sports_premium",
        "name": "CTV Sports Premium",
        "description": "Premium CTV inventory on sports content",
        "publisher_properties": [{ "publisher_domain": "sportsnetwork.com", "selection_type": "all" }],
        "format_options": [{ "format_kind": "video_hosted", "params": { "aspect_ratio": "16:9", "duration_ms_exact": 30000 } }],
        "delivery_type": "guaranteed",
        "pricing_options": [{ "pricing_option_id": "cpm_fixed", "pricing_model": "cpm", "price": 45.00, "currency": "USD" }],
        "reporting_capabilities": {
          "available_reporting_frequencies": ["daily"],
          "expected_delay_minutes": 60,
          "timezone": "America/New_York",
          "supports_webhooks": false,
          "available_metrics": ["impressions", "spend", "clicks"],
          "date_range_support": "date_range"
        }
      }
    ]
  },
  
  createMediaBuyRequest: {
    "idempotency_key": "create-media-buy-001",
    "account": { "account_id": "acc_nova_motors_001" },
    "brand": { "domain": "novamotors.example" },
    "packages": [
      {
        "product_id": "ctv_sports_premium",
        "pricing_option_id": "cpm_fixed",
        "budget": 50000,
        "format_kind": "video_hosted",
        "params": { "aspect_ratio": "16:9", "duration_ms_exact": 30000 }
      }
    ],
    "start_time": "2024-01-01T00:00:00Z",
    "end_time": "2024-01-31T23:59:59Z"
  },
  
  createMediaBuyResponse: {
    "status": "completed",
    "media_buy_id": "mb_12345",
    "media_buy_status": "active",
    "confirmed_at": "2026-05-27T09:00:00Z",
    "revision": 1,
    "packages": [
      {
        "package_id": "pkg_12345_001",
      }
    ]
  },

  createMediaBuyRequestNoAccountId: {
    "idempotency_key": "create-media-buy-no-account-001",
    "account": { "brand": { "domain": "acmecorp.com" }, "operator": "acmecorp.com" },
    "brand": { "domain": "acmecorp.com" },
    "packages": [
      {
        "product_id": "display_premium_sites",
        "pricing_option_id": "cpm_standard",
        "budget": 25000
      }
    ],
    "start_time": "2024-01-01T00:00:00Z",
    "end_time": "2024-01-31T23:59:59Z"
  },

  createMediaBuyRequestAsap: {
    "idempotency_key": "create-media-buy-asap-001",
    "account": { "account_id": "acc_acme_001" },
    "brand": { "domain": "acmecorp.com" },
    "packages": [
      {
        "product_id": "display_premium_sites",
        "pricing_option_id": "cpm_standard",
        "budget": 25000,
        "format_kind": "image",
        "params": { "width": 300, "height": 250 }
      }
    ],
    "start_time": "asap",
    "end_time": "2024-10-03T23:59:59Z"
  },
  
  // Signals examples
  getSignalsRequest: {
    "signal_spec": "High-income households interested in luxury goods",
    "destinations": [
      { "type": "platform", "platform": "the-trade-desk" },
      { "type": "platform", "platform": "amazon-dsp" }
    ],
    "countries": ["US"]
  },
  
  getSignalsResponse: {
    "status": "completed",
    "cache_scope": "public",
    "signals": [
      {
        "signal_ref": {
          "scope": "data_provider",
          "data_provider_domain": "pinnacle-data.example",
          "signal_id": "luxury_auto_intenders"
        },
        "signal_agent_segment_id": "luxury_auto_intenders",
        "name": "Luxury Automotive Intenders",
        "description": "High-income individuals researching luxury vehicles",
        "signal_type": "marketplace",
        "data_provider": "Pinnacle Data",
        "coverage_percentage": 12,
        "deployments": [
          {
            "type": "platform",
            "platform": "the-trade-desk",
            "is_live": true,
            "scope": "platform-wide",
            "decisioning_platform_segment_id": "ttd_exp_lux_auto_123"
          }
        ],
        "pricing_options": [
          { "pricing_option_id": "cpm_standard", "model": "cpm", "cpm": 3.50, "currency": "USD" }
        ]
      }
    ]
  },
  
  activateSignalRequest: {
    "idempotency_key": "activate-signal-001",
    "signal_agent_segment_id": "luxury_auto_intenders",
    "destinations": [
      { "type": "platform", "platform": "the-trade-desk" }
    ],
    "account": { "account_id": "agency-123-ttd" }
  },
  
  activateSignalResponse: {
    "status": "completed",
    "deployments": [
      {
        "type": "platform",
        "platform": "the-trade-desk",
        "is_live": true,
        "decisioning_platform_segment_id": "ttd_agency123_lux_auto"
      }
    ]
  }
};

// Main test execution
async function runTests() {
  log('🧪 Starting Example Data Validation Tests', 'info');
  log('===========================================');

  // Load all schemas first
  await loadSchemas(SCHEMA_BASE_DIR);
  // The schema build generates each task's response from its status bodies.
  for (const schema of generatedSchemaDocuments(SCHEMA_BASE_DIR).values()) {
    const schemaAjv = new Ajv({ allErrors: true, verbose: true, strict: false, discriminator: true, loadSchema: loadExternalSchema });
    addFormats(schemaAjv);
    schemas[schema.$id] = await schemaAjv.compileAsync(structuredClone(schema));
  }

  // Core data model tests
  test('Product example validates against schema', () => {
  return validateAgainstSchema(
    exampleData.product, 
    '/schemas/core/product.json', 
    'Product example'
  );
});

test('Media Buy example validates against schema', () => {
  return validateAgainstSchema(
    exampleData.mediaBuy, 
    '/schemas/core/media-buy.json', 
    'Media Buy example'
  );
});

test('Package example validates against schema', () => {
  return validateAgainstSchema(
    exampleData.package, 
    '/schemas/core/package.json', 
    'Package example'
  );
});

test('Creative Asset example validates against schema', () => {
  return validateAgainstSchema(
    exampleData.creativeAsset, 
    '/schemas/core/creative-asset.json', 
    'Creative Asset example'
  );
});

test('Targeting example validates against schema', () => {
  return validateAgainstSchema(
    exampleData.targeting, 
    '/schemas/core/targeting.json', 
    'Targeting example'
  );
});

test('Frequency Cap example validates against schema', () => {
  return validateAgainstSchema(
    exampleData.frequencyCap, 
    '/schemas/core/frequency-cap.json', 
    'Frequency Cap example'
  );
});

test('Format example validates against schema', () => {
  return validateAgainstSchema(
    exampleData.format, 
    '/schemas/core/format.json', 
    'Format example'
  );
});

test('Outcome Measurement example validates against schema', () => {
  return validateAgainstSchema(
    exampleData.outcome_measurement,
    '/schemas/core/outcome-measurement.json',
    'Outcome Measurement example'
  );
});

test('Creative Policy example validates against schema', () => {
  return validateAgainstSchema(
    exampleData.creativePolicy, 
    '/schemas/core/creative-policy.json', 
    'Creative Policy example'
  );
});

test('Error example validates against schema', () => {
  return validateAgainstSchema(
    exampleData.error, 
    '/schemas/core/error.json', 
    'Error example'
  );
});

test('Response example validates against schema', () => {
  return validateAgainstSchema(
    exampleData.response, 
    '/schemas/core/response.json', 
    'Response example'
  );
});

// Request/Response tests
test('get_products request validates against schema', () => {
  return validateAgainstSchema(
    exampleData.getProductsRequest, 
    '/schemas/media-buy/get-products-request.json', 
    'get_products request'
  );
});

test('get_products response validates against schema', () => {
  return validateAgainstSchema(
    exampleData.getProductsResponse, 
    '/schemas/media-buy/get-products-response.json', 
    'get_products response'
  );
});

test('create_media_buy request validates against schema', () => {
  return validateAgainstSchema(
    exampleData.createMediaBuyRequest, 
    '/schemas/media-buy/create-media-buy-request.json', 
    'create_media_buy request'
  );
});

test('create_media_buy response validates against schema', () => {
  return validateAgainstSchema(
    exampleData.createMediaBuyResponse,
    '/schemas/media-buy/create-media-buy-response.json',
    'create_media_buy response'
  );
});

test('create_media_buy request without account_id validates against schema', () => {
  return validateAgainstSchema(
    exampleData.createMediaBuyRequestNoAccountId,
    '/schemas/media-buy/create-media-buy-request.json',
    'create_media_buy request without account_id'
  );
});

test('create_media_buy request with ASAP start validates against schema', () => {
  return validateAgainstSchema(
    exampleData.createMediaBuyRequestAsap,
    '/schemas/media-buy/create-media-buy-request.json',
    'create_media_buy request with ASAP start'
  );
});

test('get_signals request validates against schema', () => {
  return validateAgainstSchema(
    exampleData.getSignalsRequest, 
    '/schemas/signals/get-signals-request.json', 
    'get_signals request'
  );
});

test('get_signals response validates against schema', () => {
  return validateAgainstSchema(
    exampleData.getSignalsResponse, 
    '/schemas/signals/get-signals-response.json', 
    'get_signals response'
  );
});

test('activate_signal request validates against schema', () => {
  return validateAgainstSchema(
    exampleData.activateSignalRequest, 
    '/schemas/signals/activate-signal-request.json', 
    'activate_signal request'
  );
});

test('activate_signal response validates against schema', () => {
  return validateAgainstSchema(
    exampleData.activateSignalResponse, 
    '/schemas/signals/activate-signal-response.json', 
    'activate_signal response'
  );
});

  // Print results
  log('\n===========================================');
  log(`Tests completed: ${totalTests}`);
  log(`✅ Passed: ${passedTests}`, 'success');
  log(`❌ Failed: ${failedTests}`, failedTests > 0 ? 'error' : 'success');

  if (failedTests > 0) {
    process.exit(1);
  } else {
    log('\n🎉 All example validation tests passed!', 'success');
  }
}

// Run the tests
runTests().catch(error => {
  log(`Test execution failed: ${error.message}`, 'error');
  process.exit(1);
});
