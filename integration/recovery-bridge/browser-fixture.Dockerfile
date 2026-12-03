# Browser fixture for the continuous private-image journey (integration/recovery-bridge/image).
# The recovery fixture dependencies from Dockerfile.recovery plus the Chromium build pinned by
# the lockfile's @playwright/test 1.65.1 (Chromium 159). Built by the image script from stdin,
# with no build context: docker build -t demousd-recovery:browser-fixture - < this file
FROM demousd-recovery:fixture-deps
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
RUN node node_modules/@playwright/test/cli.js --version | grep -qx 'Version 1.65.1' \
    && node node_modules/@playwright/test/cli.js install --with-deps chromium
