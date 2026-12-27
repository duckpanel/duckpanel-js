const { postPackage } = require('@duckpanel/electron/build');
module.exports = { outDir: 'out/forge', packagerConfig: {}, hooks: { postPackage } };
