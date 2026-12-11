'use strict';
const assert = require('node:assert/strict');
const vscode = require('vscode');

exports.run = async function () {
  const extension = vscode.extensions.getExtension('declanjquinn.vscode-sql-workbench');
  assert.ok(extension, 'the packaged extension must be loaded in the test host');
  await extension.activate();
  const commands = await vscode.commands.getCommands();
  for (const name of ['dbClient.execute', 'dbClient.clearResults', 'dbClient.addConnection']) {
    assert.ok(commands.includes(name), `missing command ${name}`);
  }
  await vscode.commands.executeCommand('dbClient.clearResults');
  console.log(`Packaged SQL Workbench activated on VS Code ${vscode.version}, Node ${process.versions.node}.`);
};
