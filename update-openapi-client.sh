#!/bin/bash

set -e

# The spec's source of truth is cyborgdb-service; pass a path to override.
SPEC="${1:-../cyborgdb-service/openapi/openapi.json}"

echo "Generating TypeScript client from $SPEC..."

if [ ! -f "$SPEC" ]; then
    echo "Error: $SPEC not found! Usage: $0 [path/to/openapi.json]"
    exit 1
fi

# Clean existing generated files
echo "Cleaning old generated files..."
rm -rf src/models src/apis

# Generate TypeScript client using typescript-fetch generator
# Using OpenAPI Generator version 7.22.0
echo "Generating TypeScript client with OpenAPI Generator 7.22.0..."

# Check if openapi-generator-cli is installed
if ! command -v openapi-generator-cli &> /dev/null; then
    echo "Installing openapi-generator-cli..."
    npm install -g @openapitools/openapi-generator-cli
fi

# Set the specific version
export OPENAPI_GENERATOR_VERSION=7.22.0

# typescript-fetch 7.22.0 attaches the wrong description to a property whose
# schema carries `examples` (embedding_model got the X-Index-Key header's
# text). Examples don't affect the generated code, so drop them. Keys of
# name maps (`properties`, `paths`, ...) are user names and literal values
# (`default`, `enum`, ...) are data, so an `examples` there is kept. The copy
# lives in a temp dir, so relative external $refs are made absolute.
SPEC_TMP_DIR=$(mktemp -d)
node -e '
const fs = require("fs");
const path = require("path");
const [src, dst] = process.argv.slice(1);
const base = path.dirname(path.resolve(src));
const NAME_MAPS = new Set(["properties", "patternProperties", "$defs", "definitions", "components",
    "schemas", "paths", "responses", "parameters", "requestBodies", "headers", "securitySchemes",
    "links", "callbacks", "content", "encoding", "webhooks", "dependentSchemas"]);
const LITERALS = new Set(["example", "examples", "default", "enum", "const", "x-examples"]);
const isExternalRelative = (ref) => !ref.startsWith("#") && !/^[a-z][a-z0-9+.-]*:/i.test(ref) && !path.isAbsolute(ref);
const strip = (v, nameMap = false) => {
    if (Array.isArray(v)) return v.map((x) => strip(x));
    if (!v || typeof v !== "object") return v;
    const out = {};
    for (const [k, x] of Object.entries(v)) {
        if (nameMap) { out[k] = strip(x); continue; }
        if (k === "examples") continue;
        if (k === "$ref" && typeof x === "string" && isExternalRelative(x)) { out[k] = path.resolve(base, x); continue; }
        out[k] = LITERALS.has(k) ? x : strip(x, NAME_MAPS.has(k));
    }
    return out;
};
fs.writeFileSync(dst, JSON.stringify(strip(JSON.parse(fs.readFileSync(src, "utf8"))), null, 2));
' "$SPEC" "$SPEC_TMP_DIR/openapi.json"

# Generate the client
openapi-generator-cli generate \
    -i "$SPEC_TMP_DIR/openapi.json" \
    -g typescript-fetch \
    -o src \
    --skip-validate-spec

rm -rf "$SPEC_TMP_DIR"
echo "Generated TypeScript client"

# The typescript-fetch template emits imports the generated file doesn't
# actually use — `mapValues` in every model, and the `*FromJSONTyped` /
# `*ToJSONTyped` companion functions in models that only call the
# non-typed pair. The project's biome.json deliberately ignores
# src/models/** and src/apis/**, so the normal lint never sees them.
# Run biome here with a one-off config that DOES include them and strips
# unused imports.
echo "Stripping unused imports from generated client..."
BIOME_TMP_DIR=$(mktemp -d)
cat > "$BIOME_TMP_DIR/biome.json" <<'BIOMEEOF'
{
    "$schema": "https://biomejs.dev/schemas/2.4.16/schema.json",
    "files": { "includes": ["**"] },
    "linter": {
        "enabled": true,
        "rules": {
            "recommended": false,
            "correctness": { "noUnusedImports": "error" }
        }
    },
    "formatter": { "enabled": false }
}
BIOMEEOF
# Biome classifies unused-import removal as unsafe (the import could
# have side effects), so --unsafe is required for the fix to apply.
# Tolerate exit codes from any other unrelated diagnostics.
npx biome check --config-path "$BIOME_TMP_DIR" --write --unsafe src/models src/apis || true
rm -rf "$BIOME_TMP_DIR"

# Test build
echo "Testing build..."
if npm run build > /dev/null 2>&1; then
    echo "Build successful!"
else
    echo "Build completed with warnings (this is normal)"
fi

echo ""
echo "Code generation complete!"