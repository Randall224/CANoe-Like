const vm = require('node:vm');
const fs = require('node:fs');
const source = ['lang-en.js','lang-zh-CN.js','i18n.js'].map(file =>
  fs.readFileSync(require.resolve('../' + file), 'utf8')).join('\n');
function language(locale, localStorage) {
  const context = {window:{navigator:{language:locale}, localStorage}};
  vm.runInNewContext(source, context);
  return context;
}
const {L10n} = language('zh-CN');
function run(script, context, opts) {
  context.L10n ||= L10n;
  return vm.runInNewContext(script,context,opts);
}
module.exports = {language, run};
