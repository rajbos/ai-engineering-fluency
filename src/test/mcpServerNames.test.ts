import test from 'node:test';
import * as assert from 'node:assert/strict';

import { isMcpTool, lookupMcpServerName } from '../utils/toolUtils';
import { extractMcpServerName } from '../workspaceHelpers';
import { createEmptyUsageAnalysisPeriod } from '../usageAnalysisMerge';
import { analyzeToolCuration } from '../toolCuration';
import toolNamesData from '../toolNames.json';

const toolNames = toolNamesData as Record<string, string>;

test('every listed mcp__<server>__<tool> resolves to one name per server, and never to bare "MCP"', () => {
	const namesByServer = new Map<string, Set<string>>();
	for (const key of Object.keys(toolNames)) {
		const serverId = /^mcp__(.+?)__/.exec(key)?.[1].toLowerCase();
		const name = extractMcpServerName(key, toolNames);
		if (isMcpTool(key)) { assert.notEqual(name.toLowerCase(), 'mcp', key); }
		if (!serverId) { continue; }
		if (!namesByServer.has(serverId)) { namesByServer.set(serverId, new Set([extractMcpServerName(`mcp__${serverId}__not_listed_yet`, toolNames)])); }
		namesByServer.get(serverId)!.add(name);
	}
	for (const [serverId, names] of namesByServer) { assert.equal(names.size, 1, `${serverId}: ${[...names].join(', ')}`); }
});

test('servers from the MCP health chart get one friendly name', () => {
	for (const tool of ['update_plan', 'wrap_up', 'something_new']) {
		assert.equal(extractMcpServerName(`mcp__ccd_turn__${tool}`, toolNames), 'CCD Turn');
	}
	assert.equal(extractMcpServerName('mcp__computer-use__screenshot', toolNames), 'Computer Use');
	assert.equal(extractMcpServerName('mcp__claude-in-chrome__browser_batch', toolNames), 'Claude in Chrome');
	assert.equal(extractMcpServerName('mcp__Claude_Browser__navigate', toolNames), 'Claude Browser');
	for (const id of ['github-mcp-server', 'github/github-mcp-server', 'io.github.github/github-mcp-server']) {
		assert.equal(lookupMcpServerName(id, toolNames), 'GitHub MCP');
	}
});

test('a label without a server part falls back to a sibling tool, then to the server id', () => {
	const map = { mcp__srv__a: 'Just A Tool', mcp__srv__b: 'My Server: B', mcp__other__x: 'MCP: X' };
	assert.equal(extractMcpServerName('mcp__srv__a', map), 'My Server');
	assert.equal(extractMcpServerName('mcp__other__x', map), 'other');
	assert.equal(lookupMcpServerName('nope', map), undefined);
});

test('MCP management tools are not calls to an MCP server', () => {
	assert.equal(isMcpTool('mcp_reload'), false);
	assert.equal(isMcpTool('mcp_validate'), false);
	assert.equal(isMcpTool('mcp_server_validate'), true);
});

test('curation counts usage recorded under the friendly name of a configured server', () => {
	const period = createEmptyUsageAnalysisPeriod();
	period.mcpTools.byServer['Playwright MCP'] = 50;
	const tools = [{ name: 'mcp__playwright', description: '', source: 'mcp' as const, server: 'playwright' }];
	assert.equal(analyzeToolCuration(tools, period, 30, toolNames).unusedTools.length, 0);
	assert.equal(analyzeToolCuration(tools, period, 30).unusedTools.length, 1);
});
