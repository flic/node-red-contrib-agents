'use strict';

const assert = require('node:assert');
const { buildIndex, wiredFrom, wiredNodes, agentsWiredTo } = require('../lib/wiring');

describe('lib/wiring', function () {
    it('finds nodes wired from the tools output directly, through junctions and link pairs, in wiring order', function () {
        const index = buildIndex([
            { id: 'agent', type: 'ftb-agent', wires: [['answer-only'], [], ['a', 'j', 'lo']] },
            { id: 'a', type: 'ftb-agent-mcp' },
            { id: 'j', type: 'junction', wires: [['b']] },
            { id: 'b', type: 'ftb-agent-mcp' },
            { id: 'lo', type: 'link out', mode: 'link', links: ['li'], wires: [] },
            { id: 'li', type: 'link in', links: ['lo'], wires: [['c']] },
            { id: 'c', type: 'ftb-agent-skill' },
            { id: 'answer-only', type: 'ftb-agent-mcp' }
        ]);
        assert.deepStrictEqual(wiredFrom(index, 'agent', 2), ['a', 'b', 'c']);
    });

    it('follows a link pair named on one side only', function () {
        const fromOut = buildIndex([
            { id: 'agent', wires: [[], [], ['lo']] },
            { id: 'lo', type: 'link out', links: ['li'] },
            { id: 'li', type: 'link in', wires: [['c']] },
            { id: 'c', type: 'ftb-agent-mcp' }
        ]);
        assert.deepStrictEqual(wiredFrom(fromOut, 'agent', 2), ['c']);
        const fromIn = buildIndex([
            { id: 'agent', wires: [[], [], ['lo']] },
            { id: 'lo', type: 'link out' },
            { id: 'li', type: 'link in', links: ['lo'], wires: [['c']] },
            { id: 'c', type: 'ftb-agent-mcp' }
        ]);
        assert.deepStrictEqual(wiredFrom(fromIn, 'agent', 2), ['c']);
    });

    it('stops at any other node, at disabled nodes and at link outs in return mode', function () {
        const index = buildIndex([
            { id: 'agent', wires: [[], [], ['sw', 'off', 'lo-off', 'ret']] },
            { id: 'sw', type: 'switch', wires: [['behind-switch']] },
            { id: 'behind-switch', type: 'ftb-agent-mcp' },
            { id: 'off', type: 'ftb-agent-mcp', d: true },
            { id: 'lo-off', type: 'link out', d: true, links: ['li'] },
            { id: 'ret', type: 'link out', mode: 'return', links: ['li'] },
            { id: 'li', type: 'link in', links: ['lo-off', 'ret'], wires: [['behind-link']] },
            { id: 'behind-link', type: 'ftb-agent-mcp' }
        ]);
        // The switch and the return-mode link out end the path; neither is a tool node, which the
        // agent sees by their missing agentToolSource/agentSkill.
        assert.deepStrictEqual(wiredFrom(index, 'agent', 2), ['sw', 'ret']);
    });

    it('survives a loop of junctions', function () {
        const index = buildIndex([
            { id: 'agent', wires: [[], [], ['j1']] },
            { id: 'j1', type: 'junction', wires: [['j2']] },
            { id: 'j2', type: 'junction', wires: [['j1', 't']] },
            { id: 't', type: 'ftb-agent-mcp' }
        ]);
        assert.deepStrictEqual(wiredFrom(index, 'agent', 2), ['t']);
    });

    it('keeps only live nodes, and maps ids inside a subflow instance', function () {
        const configs = [
            { id: 'ag', type: 'ftb-agent', z: 'sf', wires: [[], [], ['t1', 'gone']] },
            { id: 't1', type: 'ftb-agent-mcp', z: 'sf' },
            { id: 'gone', type: 'ftb-agent-mcp', z: 'sf' }
        ];
        const live = { 'inst-t1': { id: 'inst-t1' } };
        const RED = { nodes: { eachNode: cb => configs.forEach(cb), getNode: id => live[id] } };
        assert.deepStrictEqual(wiredNodes(RED, { id: 'inst-ag', _alias: 'ag' }).map(n => n.id), ['inst-t1']);

        const plain = { t1: { id: 't1' } };
        const RED2 = { nodes: { eachNode: cb => configs.forEach(cb), getNode: id => plain[id] } };
        assert.deepStrictEqual(wiredNodes(RED2, { id: 'ag' }).map(n => n.id), ['t1']);
    });

    it('finds the agents whose tools output reaches a node, also through a junction, and not disabled ones', function () {
        const configs = [
            { id: 'hemmet', type: 'ftb-agent', identity: 'idH', wires: [[], [], ['t']] },
            { id: 'media', type: 'ftb-agent', identity: 'idM', wires: [[], [], ['j']] },
            { id: 'j', type: 'junction', wires: [['t']] },
            { id: 'off', type: 'ftb-agent', d: true, wires: [[], [], ['t']] },
            { id: 'other', type: 'ftb-agent', wires: [['t'], [], []] },
            { id: 't', type: 'ftb-agent-mcp' }
        ];
        const RED = { nodes: { eachNode: cb => configs.forEach(cb) } };
        assert.deepStrictEqual(agentsWiredTo(RED, { id: 't' }).map(a => a.id), ['hemmet', 'media']);
    });
});
