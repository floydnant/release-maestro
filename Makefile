.PHONY: dev dev-allocate dev-release dev-reallocate dev-status dev-list dev-stop dev-recover dev-log dev-instance-self-test serve-renderer build build-prod build-engine generate-icons package package-dir run-packaged install-packaged test test-tools test-watch test-core test-electron test-renderer test-engine design-tokens design-tokens-watch design-tokens-check e2e e2e-production e2e-renderer e2e-show-report typecheck-e2e typecheck-js lint format f format-check dependency-policy-check agents-check sure affected db-generate db-studio db-check db-truncate-library clean install rebuild-electron rebuild-node help

ICON_DIR := apps/maestro-renderer/src/assets/icons
ICON_SOURCE := $(ICON_DIR)/app-icon.png
SKIP_NX_CACHE := false
E2E_REPORT := electron
PNPM := pnpm
ARTIFACT_DIR := dist/executables
TOOLS_TEST_ARGS ?=

.PHONY: security security-runtimes security-tools security-policy-check security-remediation-plan security-remediate sbom sbom-release
security-tools: ## Download checksum-pinned security tools for this platform
	node tools/security/cli.mjs install
security: ## Scan both lockfiles for known vulnerabilities (requires network)
	node tools/security/cli.mjs scan
security-runtimes: ## Inventory bundled browser engines and flag stale or unknown versions (requires network)
	node tools/security/runtimes.mjs $(if $(filter 1,$(INVENTORY_ONLY)),--inventory-only,)
security-remediation-plan: ## Scan and preview eligible npm and Node fixes without changing dependency inputs
	node tools/security/remediate.mjs plan
security-remediate: ## Apply and verify npm and Node fixes on committed dependency inputs
	node tools/security/remediate.mjs apply
security-policy-check: ## Validate vulnerability exception fields and date formats
	node tools/security/cli.mjs policy
sbom: ## Generate repository and runtime CycloneDX SBOMs in dist/security
	node tools/security/cli.mjs sbom
sbom-release: ## Generate source and artifact SBOMs for an existing package (ARTIFACT_DIR=path)
	node tools/security/cli.mjs sbom "$(ARTIFACT_DIR)"

# Development
dev: ## Start dev server (electron + renderer with hot reload)
	RELEASE_MAESTRO_PNPM_COMMAND='$(PNPM)' node tools/dev-instance/cli.mjs run-dev

dev-allocate: ## Reserve this worktree's stable development ports
	node tools/dev-instance/cli.mjs dev-allocate
dev-release: ## Release this worktree's idle development allocation (FORCE=1 discards corrupt ownership metadata)
	node tools/dev-instance/cli.mjs dev-release $(if $(FORCE),--force,)
dev-reallocate: ## Replace this worktree's idle development port bundle
	node tools/dev-instance/cli.mjs dev-reallocate
dev-status: ## Show this worktree's development allocation and holders
	node tools/dev-instance/cli.mjs dev-status $(if $(JSON),--json,)
dev-list: ## Show development and verification instances across all worktrees
	node tools/dev-instance/cli.mjs dev-list $(if $(JSON),--json,)
dev-stop: ## Stop only validated processes owned by this worktree
	node tools/dev-instance/cli.mjs dev-stop
dev-recover: ## Clear the registry recovery marker after stopping live processes
	node tools/dev-instance/cli.mjs dev-recover
dev-log: ## Print orchestration events (FOLLOW=1 follows, JSON=1 emits JSONL)
	node tools/dev-instance/cli.mjs dev-log $(if $(FOLLOW),--follow,) $(if $(JSON),--json,)
dev-instance-self-test: ## Verify the instance manager with two live worktrees
	node tools/dev-instance/self-test.mjs

serve-renderer: ## Start only the renderer dev server
	$(PNPM) exec nx serve maestro-renderer

# Build
build: ## Build all projects (development config)
	$(PNPM) exec nx run-many -t build -c development
build-prod: ## Build all projects (production config)
	$(PNPM) exec nx run-many -t build -p maestro-renderer maestro-electron -c production
build-engine: ## Build the Rust metadata-engine worker binary (release)
	$(PNPM) exec nx run metadata-engine:build-package

# Package & Release
generate-icons: ## Generate app icon variants from app-icon.png
	@test -f "$(ICON_SOURCE)" || (echo "Missing $(ICON_SOURCE)" && exit 1)
	@command -v magick >/dev/null || (echo "Missing ImageMagick: install 'magick'" && exit 1)
	@command -v iconutil >/dev/null || (echo "Missing iconutil: run this target on macOS" && exit 1)
	@iconset_dir="$$(mktemp -d)/release-maestro.iconset"; \
		mkdir -p "$$iconset_dir"; \
		magick "$(ICON_SOURCE)" -resize 512x512 "$(ICON_DIR)/favicon.512x512.png"; \
		magick "$(ICON_SOURCE)" -resize 256x256 "$(ICON_DIR)/favicon.256x256.png"; \
		cp "$(ICON_DIR)/favicon.256x256.png" "$(ICON_DIR)/favicon.png"; \
		magick "$(ICON_SOURCE)" -define icon:auto-resize=256,128,64,48,32,16 "$(ICON_DIR)/favicon.ico"; \
		for size in 16 32 128 256 512; do \
			magick "$(ICON_SOURCE)" -resize "$${size}x$${size}" "$$iconset_dir/icon_$${size}x$${size}.png"; \
			doubled=$$((size * 2)); \
			magick "$(ICON_SOURCE)" -resize "$${doubled}x$${doubled}" "$$iconset_dir/icon_$${size}x$${size}@2x.png"; \
		done; \
		iconutil -c icns "$$iconset_dir" -o "$(ICON_DIR)/favicon.icns"; \
		rm -rf "$$(dirname "$$iconset_dir")"

package: ## Build and package as distributable (DMG/zip)
	$(PNPM) exec nx make maestro-electron
package-dir: ## Build and package (directory only, no installer)
	$(PNPM) exec nx package maestro-electron
run-packaged: package-dir ## Run the packaged app (macOS) and keep terminal attached for logs
	dist/packages/mac-arm64/Release\ Maestro.app/Contents/MacOS/Release\ Maestro
open-dmg: ## Open the generated DMG file (macOS)
	dmgPath="$$(find dist/executables -name '*.dmg' -print -quit | tr -d '\n')" && \
	open "$$dmgPath"
install-dmg: package ## Install the packaged app (macOS) using the DMG
	dmgPath="$$(find dist/executables -name '*-universal.dmg' -print -quit | tr -d '\n')" && \
	hdiutil attach "$$dmgPath" && \
	volumeName="$$(find /Volumes -d -name "Release Maestro *-universal" -print -quit | tr -d '\n')" && \
	appPath="$$volumeName/Release Maestro.app" && \
	cp -R "$$appPath" /Applications && \
	hdiutil detach "$$volumeName"

# Test
test: test-tools ## Run all tests
	$(PNPM) exec nx run-many -t test --skipNxCache=$(SKIP_NX_CACHE)
test-tools: typecheck-js ## Type-check JavaScript and run repository tools tests
	NODE_OPTIONS='--experimental-vm-modules --disable-warning=ExperimentalWarning' $(PNPM) exec jest --config tools/jest.config.cjs --runInBand $(TOOLS_TEST_ARGS)
test-watch: ## Run all tests in watch mode
	$(PNPM) exec nx run-many -t test -- --watch
test-core: ## Run core library tests
	$(PNPM) exec nx test maestro-core
test-electron: ## Run electron backend tests
	$(PNPM) exec nx test maestro-electron
test-renderer: ## Run renderer tests
	$(PNPM) exec nx test maestro-renderer
design-tokens: ## Generate renderer design-token artifacts
	$(PNPM) exec nx run maestro-renderer:design-tokens-generate
design-tokens-watch: ## Regenerate renderer design-token artifacts when token files change
	$(PNPM) exec nx run maestro-renderer:design-tokens-watch
design-tokens-check: ## Test and verify renderer design-token artifacts
	$(PNPM) exec nx run maestro-renderer:design-tokens-check
test-engine: ## Run metadata-engine (Rust) tests
	$(PNPM) exec nx test metadata-engine

e2e: ## Run full Electron end-to-end tests
	$(PNPM) exec nx run maestro-e2e:e2e
e2e-production: package-dir ## Package and run Electron end-to-end tests for the current OS
	$(PNPM) exec nx run maestro-e2e:e2e-production
e2e-renderer: ## Run renderer only end-to-end tests
	$(PNPM) exec nx run maestro-e2e:e2e-renderer
e2e-show-report: ## Show an e2e report (E2E_REPORT=electron, renderer, or production)
	$(PNPM) exec playwright show-report playwright-report/$(E2E_REPORT)

# Code Quality
typecheck-e2e: ## Type-check the end-to-end test suite (also runs automatically before e2e)
	$(PNPM) exec nx run maestro-e2e:typecheck
typecheck-js: ## Type-check all repository JavaScript with JSDoc
	node tools/typecheck-javascript.mjs
lint: typecheck-js ## Type-check JavaScript and lint all projects
	$(PNPM) exec nx run-many -t lint --output-style=stream --skipNxCache=$(SKIP_NX_CACHE)
format: ## Format all files
	$(PNPM) exec prettier --write "./**/*.ts" "./**/*.html" "./**/*.css" "./**/*.json" "./**/*.md" "./**/*.yaml" "./**/*.yml" "./**/*.mjs"
	@echo ""
	@git status --short
f: format
format-check: ## Check formatting
	$(PNPM) exec prettier --check "./**/*.ts" "./**/*.html" "./**/*.css" "./**/*.json" "./**/*.md" "./**/*.yaml" "./**/*.yml" "./**/*.mjs"

dependency-policy-check: ## Verify exact dependencies and immutable GitHub Action references
	node tools/verify-dependency-policy.mjs

agents-check: ## Verify the canonical agent skills and their harness adapters
	node tools/verify-agent-harness.mjs

sure: format test-tools ## Format, lint, build, unit test, and development E2E; build is the app type gate
	$(PNPM) exec nx run-many -t build -c development --exclude=maestro-electron --skipNxCache=$(SKIP_NX_CACHE)
	$(PNPM) exec nx run-many -t lint,test -c development --skipNxCache=$(SKIP_NX_CACHE)
	$(PNPM) exec nx run-many -t e2e,e2e-renderer -c development --skipNxCache=$(SKIP_NX_CACHE)
affected: typecheck-js ## Type-check JavaScript and run checks on affected projects
	$(PNPM) exec nx affected -t build --exclude=maestro-electron --skipNxCache=$(SKIP_NX_CACHE)
	$(PNPM) exec nx affected -t lint,test --skipNxCache=$(SKIP_NX_CACHE)
	$(PNPM) exec nx affected -t e2e,e2e-renderer --skipNxCache=$(SKIP_NX_CACHE)

# Database
drizzleCommand = mkdir -p .app-data.dev/data && DATABASE_URL=file:./.app-data.dev/data/mailbox-tool.db ELECTRON_RUN_AS_NODE=1 $(PNPM) exec electron ./node_modules/drizzle-kit/bin.cjs
db-generate: ## Generate a new migration with the given NAME (e.g. make db-generate NAME=add_users_table)
	@test -n "$(NAME)" || (echo "Usage: make db-generate NAME=migration_name" && exit 1)
	$(drizzleCommand) generate --name=$(NAME)
db-studio: ## Open drizzle studio
	$(drizzleCommand) studio 
# db-check generates into scratch directories. drizzle-kit exits 0 even when it cannot load the
# schema, so a generate from scratch must write a migration to prove the schema loads. A generate
# into a copy of the migrations then writes something only if the schema changed without one.
# drizzle-kit ignores drizzle.config.ts once flags are passed, and needs a relative --out.
dbCheckDir = tmp/db-check
drizzleGenerateFromSchema = $(drizzleCommand) generate --dialect=sqlite --schema=apps/maestro-electron/src/app/database/drizzle.schema.ts
db-check: ## Check the migrations are consistent and the schema needs no new migration
	$(drizzleCommand) check
	rm -rf $(dbCheckDir) && mkdir -p $(dbCheckDir)/fresh $(dbCheckDir)/migrations && cp -R drizzle/. $(dbCheckDir)/migrations
	$(drizzleGenerateFromSchema) --out=$(dbCheckDir)/fresh --name=fresh
	@ls $(dbCheckDir)/fresh/*.sql >/dev/null 2>&1 || (echo "drizzle-kit could not load the schema; see the error above." && exit 1)
	$(drizzleGenerateFromSchema) --out=$(dbCheckDir)/migrations --name=unmigrated
	@diff -rq drizzle $(dbCheckDir)/migrations || (echo "The schema has changes without a migration: run make db-generate NAME=<name>." && exit 1)
	rm -rf $(dbCheckDir)
db-truncate-library: ## Truncate library tables (keeps migrations + feed tables) and delete the library scan state
	ELECTRON_RUN_AS_NODE=1 $(PNPM) exec electron apps/maestro-electron/tools/db-truncate-library.cjs

# Maintenance
clean: ## Clean build outputs and caches
	rm -rf dist/ release/ .angular/cache/
	$(PNPM) exec nx reset
.PHONY: i
install: ## Install pnpm packages, Rust crates, and Playwright Chromium dependencies
	$(PNPM) install --frozen-lockfile
	cargo fetch --locked --manifest-path apps/metadata-engine/Cargo.toml
	$(PNPM) exec playwright install --with-deps chromium
i: install ## Alias for install
rebuild-electron: ## Rebuild native dependencies (e.g. after Electron version change)
	$(PNPM) exec electron-rebuild -f -w better-sqlite3
rebuild-node: ## Rebuild native dependencies for Node.js (e.g. after Node version change)
	$(PNPM) rebuild better-sqlite3

# Help
help: ## Show this help
	@grep -E '^[a-zA-Z0-9_-]+:.*?## .*$$' $(MAKEFILE_LIST) | sort | awk 'BEGIN {FS = ":.*?## "}; {printf "\033[36m%-20s\033[0m %s\n", $$1, $$2}'

.DEFAULT_GOAL := help
