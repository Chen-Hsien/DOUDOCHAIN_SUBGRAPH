import { afterEach, assert, beforeEach, clearStore, dataSourceMock, test } from 'matchstick-as/assembly/index';
import { Address, BigInt, Bytes, DataSourceContext } from '@graphprotocol/graph-ts';
import { FixedProbabilitySeries } from '../generated/schema';
import { decodeConfig } from '../src/fixed-probability-config';
import { deploymentId, entityId, scopeId, uintKey } from '../src/fixed-probability-ids';
import * as h from '../src/fixed-probability';
import * as m from './fixed-probability-utils';
import { CONFIG_HASH, EMPTY_CONFIG, GOLDEN_CONFIG, POLICY, SCOPE } from './fixtures/fixed-probability-config';
import { LIVE_CONFIG, LIVE_CONFIG_HASH } from './fixtures/fixed-probability-v3-live';

const BUYER = Address.fromString('0x1111111111111111111111111111111111111111');
const NEXT = Address.fromString('0x2222222222222222222222222222222222222222');
const KEY = Bytes.fromHexString('0x' + '33'.repeat(32));
function n(value: i32): BigInt { return BigInt.fromI32(value); }
function points(value: i32): BigInt { return n(value).times(BigInt.fromString('1000000000000000000')); }

function setup(): void {
  h.handleEligibilityScopeRegistered(m.mockEligibilityScopeRegistered(Bytes.fromHexString(SCOPE), Bytes.fromHexString(POLICY), n(20)));
  h.handleSeriesCreated(m.mockSeriesCreated(n(1), Bytes.fromHexString(CONFIG_HASH), Bytes.fromHexString('0x' + '00'.repeat(31) + '20' + GOLDEN_CONFIG.slice(2))));
  h.handleSeriesStatusChanged(m.mockSeriesStatusChanged(n(1), n(0), n(1)));
  h.handleSeriesStatusChanged(m.mockSeriesStatusChanged(n(1), n(1), n(2)));
}

function purchase(quantity: i32 = 2): string {
  h.handleEligibilityConsumed(m.mockEligibilityConsumed(Bytes.fromHexString(SCOPE), KEY, n(1), n(quantity), n(quantity)));
  const rebate = quantity >= 10 ? 60 : quantity >= 5 ? 20 : 0;
  const request = m.mockOrderRequested(n(1), n(101), BUYER, n(1), Bytes.fromHexString(CONFIG_HASH), KEY, n(quantity), n(1), points(100 * quantity), points(rebate), points(100 * quantity - rebate), true, KEY, n(3), n(0));
  h.handleOrderRequested(request);
  for (let i = 0; i < quantity; i++) h.handleTransfer(m.mockTransfer(Address.zero(), BUYER, n(i + 1)));
  return entityId(request, 'order', n(1));
}

beforeEach(() => {
  clearStore();
  m.resetLogs();
  const context = new DataSourceContext();
  context.setBigInt('chainId', n(421614));
  context.setBigInt('startBlock', n(312597121));
  context.setString('protocolVersion', '3');
  dataSourceMock.setAddressAndContext(m.LOTTERY, context);
});
afterEach(() => { clearStore(); dataSourceMock.resetValues(); });

test('v3 config keeps prize intervals and content bytes', () => {
  setup();
  const created = m.mockSeriesCreated(n(1), Bytes.fromHexString(CONFIG_HASH), Bytes.fromHexString('0x' + '00'.repeat(31) + '20' + GOLDEN_CONFIG.slice(2)));
  const id = entityId(created, 'series', n(1));
  assert.fieldEquals('FixedProbabilitySeries', id, 'configData', GOLDEN_CONFIG);
  assert.fieldEquals('FixedProbabilitySeries', id, 'pricePoints', points(100).toString());
  assert.fieldEquals('FixedProbabilityPrize', id + ':prize:' + uintKey(n(4)), 'intervalEndExclusive', '10000');
  assert.entityCount('FixedProbabilityPrize', 4);
});

test('real Sepolia V3 publication indexes its tuple-encoded config and initialization', () => {
  const created = m.mockSeriesCreated(n(1), Bytes.fromHexString(LIVE_CONFIG_HASH), Bytes.fromHexString(LIVE_CONFIG));
  h.handleSeriesCreated(created);
  h.handleSeriesStatusChanged(m.mockSeriesStatusChanged(n(1), n(0), n(1)));
  const id = entityId(created, 'series', n(1));
  assert.fieldEquals('FixedProbabilitySeries', id, 'status', 'DRAFT');
  assert.fieldEquals('FixedProbabilitySeries', id, 'pricePoints', points(100).toString());
  assert.fieldEquals('FixedProbabilitySeries', id, 'configData', '0x' + LIVE_CONFIG.slice(66));
  assert.entityCount('FixedProbabilityPrize', 3);
  const series = FixedProbabilitySeries.load(id)!;
  assert.fieldEquals('FixedProbabilitySeries', id, 'metadata', series.contentURI.slice(7));
});

test('empty arrays and unicode content URI decode without losing offsets', () => {
  const series = new FixedProbabilitySeries('decode-only');
  decodeConfig(series, Bytes.fromHexString('0x' + '00'.repeat(31) + '20' + EMPTY_CONFIG.slice(2)));
  assert.i32Equals(series.discountQuantities.length, 0);
  assert.stringEquals(series.contentURI, 'ipfs://測試/獎品.json');
});

test('purchase mints one NFT per draw before VRF settlement', () => {
  setup();
  const order = purchase(2);
  assert.entityCount('FixedProbabilityDraw', 2);
  assert.entityCount('FixedProbabilityNFT', 2);
  assert.fieldEquals('FixedProbabilityOrder', order, 'state', 'PENDING');
  assert.fieldEquals('FixedProbabilityOrder', order, 'claimedCount', '2');
  assert.fieldEquals('FixedProbabilityDraw', entityId(m.mockTransfer(Address.zero(), BUYER, n(1)), 'draw', n(1)), 'claimed', 'true');
});

test('series history advances only after a completed reveal and ignores purchases and status changes', () => {
  setup();
  const order = purchase(1);
  const series = entityId(m.mockTransfer(Address.zero(), BUYER, n(1)), 'series', n(1));
  const unopenedKey = uintKey(n(0)) + ':' + uintKey(n(1));
  assert.fieldEquals('FixedProbabilitySeries', series, 'latestRevealAt', '0');
  assert.fieldEquals('FixedProbabilitySeries', series, 'latestRevealSortKey', unopenedKey);
  h.handleRandomnessStored(m.mockRandomnessStored(n(1), n(101), [n(0)]));
  const draw = m.mockDrawSettled(n(1), n(1), n(0), n(0), n(1));
  draw.block.timestamp = n(100);
  h.handleDrawSettled(draw);
  assert.fieldEquals('FixedProbabilitySeries', series, 'latestRevealSortKey', unopenedKey);
  const settled = m.mockOrderSettled(n(1), true, n(0), points(100));
  settled.block.timestamp = n(100);
  h.handleOrderSettled(settled);
  const revealedKey = uintKey(n(100)) + ':' + uintKey(n(1));
  assert.fieldEquals('FixedProbabilityOrder', order, 'state', 'SETTLED');
  assert.fieldEquals('FixedProbabilitySeries', series, 'latestRevealAt', '100');
  assert.fieldEquals('FixedProbabilitySeries', series, 'latestRevealSortKey', revealedKey);
  // Replaying the same log leaves the projection unchanged.
  h.handleOrderSettled(settled);
  const paused = m.mockSeriesStatusChanged(n(1), n(2), n(3));
  paused.block.timestamp = n(200);
  h.handleSeriesStatusChanged(paused);
  assert.fieldEquals('FixedProbabilitySeries', series, 'latestRevealSortKey', revealedKey);
});

test('a later reveal moves the same series ahead of newer series IDs', () => {
  setup();
  purchase(1);
  h.handleRandomnessStored(m.mockRandomnessStored(n(1), n(101), [n(0)]));
  h.handleDrawSettled(m.mockDrawSettled(n(1), n(1), n(0), n(0), n(1)));
  const first = m.mockOrderSettled(n(1), true, n(0), points(100));
  first.block.timestamp = n(100);
  h.handleOrderSettled(first);

  h.handleEligibilityConsumed(m.mockEligibilityConsumed(Bytes.fromHexString(SCOPE), KEY, n(2), n(1), n(2)));
  h.handleOrderRequested(m.mockOrderRequested(n(2), n(102), BUYER, n(1), Bytes.fromHexString(CONFIG_HASH), KEY, n(1), n(2), points(100), n(0), points(100), true, KEY, n(3), n(1)));
  assert.fieldEquals('FixedProbabilitySeries', entityId(first, 'series', n(1)), 'latestRevealAt', '100');
  h.handleTransfer(m.mockTransfer(Address.zero(), BUYER, n(2)));
  h.handleRandomnessStored(m.mockRandomnessStored(n(2), n(102), [n(0)]));
  h.handleDrawSettled(m.mockDrawSettled(n(2), n(2), n(0), n(0), n(1)));
  const second = m.mockOrderSettled(n(2), true, n(0), points(100));
  second.block.timestamp = n(300);
  h.handleOrderSettled(second);
  const series = entityId(second, 'series', n(1));
  assert.fieldEquals('FixedProbabilitySeries', series, 'latestRevealAt', '300');
  assert.fieldEquals('FixedProbabilitySeries', series, 'latestRevealSortKey', uintKey(n(300)) + ':' + uintKey(n(1)));
  assert.assertTrue((uintKey(n(300)) + ':' + uintKey(n(1))) > (uintKey(n(200)) + ':' + uintKey(n(999))));
  assert.assertTrue((uintKey(n(300)) + ':' + uintKey(n(9))) > (uintKey(n(300)) + ':' + uintKey(n(1))));
});

test('VRF reveals the already minted NFTs and exchange updates the same asset', () => {
  setup();
  const order = purchase(2);
  h.handleRandomnessStored(m.mockRandomnessStored(n(1), n(101), [n(0), n(5000)]));
  h.handleDrawSettled(m.mockDrawSettled(n(1), n(1), n(0), n(0), n(1)));
  h.handleDrawSettled(m.mockDrawSettled(n(1), n(2), n(1), n(5000), n(4)));
  h.handleOrderSettled(m.mockOrderSettled(n(1), true, n(0), points(200)));
  h.handleUpdateTicketStatus(m.mockUpdateTicketStatus(n(1), n(1), n(1), false, true));
  h.handleUpdateTicketStatus(m.mockUpdateTicketStatus(n(1), n(1), n(1), true, true));
  assert.fieldEquals('FixedProbabilityOrder', order, 'state', 'SETTLED');
  assert.fieldEquals('FixedProbabilityDraw', entityId(m.mockTransfer(Address.zero(), BUYER, n(2)), 'draw', n(2)), 'prizeId', '4');
  assert.fieldEquals('FixedProbabilityNFT', entityId(m.mockTransfer(Address.zero(), BUYER, n(1)), 'nft', n(1)), 'exchanged', 'true');
});

test('NFT ownership transfers remain visible after purchase', () => {
  setup();
  purchase(1);
  const transfer = m.mockTransfer(BUYER, NEXT, n(1));
  h.handleTransfer(transfer);
  assert.fieldEquals('FixedProbabilityNFT', entityId(transfer, 'nft', n(1)), 'currentOwner', NEXT.toHexString());
  assert.fieldEquals('WalletPrizeSeries', transfer.address.toHexString() + ':' + NEXT.toHexString() + ':1', 'count', '1');
  assert.fieldEquals('WalletPrizeSeries', transfer.address.toHexString() + ':' + BUYER.toHexString() + ':1', 'count', '0');
});

test('paid free-order refund retains purchase membership levels', () => {
  setup();
  const order = purchase(2);
  h.handleRandomnessStored(m.mockRandomnessStored(n(1), n(101), [n(0), n(5000)]));
  h.handleDrawSettled(m.mockDrawSettled(n(1), n(1), n(0), n(0), n(1)));
  h.handleDrawSettled(m.mockDrawSettled(n(1), n(2), n(1), n(5000), n(4)));
  h.handleOrderSettled(m.mockOrderSettled(n(1), true, n(0), points(200)));
  h.handleOrderAccountingFinalized(m.mockOrderAccountingFinalized(n(1), BUYER, KEY, n(0), points(200), n(0), n(3), n(4), n(1900000000)));
  assert.fieldEquals('FixedProbabilityOrder', order, 'accountingFinalized', 'true');
  assert.fieldEquals('FixedProbabilityOrder', order, 'previousLevel', '3');
  assert.fieldEquals('FixedProbabilityOrder', order, 'newLevel', '4');
  assert.fieldEquals('FixedProbabilityOrder', order, 'refundPoints', points(200).toString());
});

test('incorrect VRF prize mapping is rejected', () => {
  setup();
  purchase(1);
  h.handleRandomnessStored(m.mockRandomnessStored(n(1), n(101), [n(0)]));
  h.handleDrawSettled(m.mockDrawSettled(n(1), n(1), n(0), n(0), n(4)));
}, true);

test('eligibility consumption remains scoped and accounting is independent', () => {
  setup();
  const order = purchase(1);
  assert.fieldEquals('FixedProbabilityEligibilityUsage', scopeId(m.mockTransfer(Address.zero(), BUYER, n(1)), Bytes.fromHexString(SCOPE)) + ':key:' + KEY.toHexString(), 'usedDraws', '1');
  h.handleRandomnessStored(m.mockRandomnessStored(n(1), n(101), [n(9999)]));
  h.handleDrawSettled(m.mockDrawSettled(n(1), n(1), n(0), n(9999), n(4)));
  h.handleOrderSettled(m.mockOrderSettled(n(1), false, n(65535), n(0)));
  h.handleOrderAccountingFinalized(m.mockOrderAccountingFinalized(n(1), BUYER, KEY, points(100), n(0), n(2), n(3), n(4), n(1900000000)));
  assert.fieldEquals('FixedProbabilityOrder', order, 'accountingFinalized', 'true');
  assert.fieldEquals('FixedProbabilityOrder', order, 'claimedCount', '1');
});

test('createSeries indexes the complete SeriesCreated then NONE to DRAFT sequence', () => {
  h.handleEligibilityScopeRegistered(m.mockEligibilityScopeRegistered(Bytes.fromHexString(SCOPE), Bytes.fromHexString(POLICY), n(20)));
  const created = m.mockSeriesCreated(n(1), Bytes.fromHexString(CONFIG_HASH), Bytes.fromHexString('0x' + '00'.repeat(31) + '20' + GOLDEN_CONFIG.slice(2)));
  h.handleSeriesCreated(created);
  const initial = m.mockSeriesStatusChanged(n(1), n(0), n(1));
  h.handleSeriesStatusChanged(initial);
  const id = entityId(created, 'series', n(1));
  assert.fieldEquals('FixedProbabilitySeries', id, 'status', 'DRAFT');
  assert.entityCount('FixedProbabilityEvent', 3);
  h.handleSeriesStatusChanged(initial); // Exact replay remains idempotent.
  assert.entityCount('FixedProbabilityEvent', 3);
});
test('all nine contract-reachable status transitions index without halting', () => {
  const names = ['NONE', 'DRAFT', 'ACTIVE', 'PAUSED', 'CLOSED'];
  for (let previous = 1; previous <= 3; previous++) {
    for (let next = 1; next <= 4; next++) {
      if (previous == next) continue;
      clearStore(); m.resetLogs(); setup();
      if (previous != 2) h.handleSeriesStatusChanged(m.mockSeriesStatusChanged(n(1), n(2), n(previous)));
      const changed = m.mockSeriesStatusChanged(n(1), n(previous), n(next));
      h.handleSeriesStatusChanged(changed);
      assert.fieldEquals('FixedProbabilitySeries', entityId(changed, 'series', n(1)), 'status', names[next]);
    }
  }
});
test('closed series cannot reopen', () => {
  setup(); h.handleSeriesStatusChanged(m.mockSeriesStatusChanged(n(1), n(2), n(4)));
  h.handleSeriesStatusChanged(m.mockSeriesStatusChanged(n(1), n(4), n(2)));
}, true);
test('NONE to ACTIVE is not a valid initialization', () => {
  h.handleEligibilityScopeRegistered(m.mockEligibilityScopeRegistered(Bytes.fromHexString(SCOPE), Bytes.fromHexString(POLICY), n(20)));
  h.handleSeriesCreated(m.mockSeriesCreated(n(1), Bytes.fromHexString(CONFIG_HASH), Bytes.fromHexString('0x' + '00'.repeat(31) + '20' + GOLDEN_CONFIG.slice(2))));
  h.handleSeriesStatusChanged(m.mockSeriesStatusChanged(n(1), n(0), n(2)));
}, true);
test('a distinct duplicate initialization is rejected', () => {
  h.handleEligibilityScopeRegistered(m.mockEligibilityScopeRegistered(Bytes.fromHexString(SCOPE), Bytes.fromHexString(POLICY), n(20)));
  h.handleSeriesCreated(m.mockSeriesCreated(n(1), Bytes.fromHexString(CONFIG_HASH), Bytes.fromHexString('0x' + '00'.repeat(31) + '20' + GOLDEN_CONFIG.slice(2))));
  h.handleSeriesStatusChanged(m.mockSeriesStatusChanged(n(1), n(0), n(1)));
  h.handleSeriesStatusChanged(m.mockSeriesStatusChanged(n(1), n(0), n(1)));
}, true);
test('an event with the wrong previous status is rejected', () => {
  setup();
  h.handleSeriesStatusChanged(m.mockSeriesStatusChanged(n(1), n(1), n(3)));
}, true);

function buybackSetup(): string {
  setup();
  const order=purchase(2);
  h.handleRandomnessStored(m.mockRandomnessStored(n(1),n(101),[n(0),n(5000)]));
  h.handleDrawSettled(m.mockDrawSettled(n(1),n(1),n(0),n(0),n(1)));
  h.handleDrawSettled(m.mockDrawSettled(n(1),n(2),n(1),n(5000),n(4)));
  h.handleOrderSettled(m.mockOrderSettled(n(1),true,n(0),points(200)));
  return order;
}
test('native burn preserves NFT and draw history without reducing claimed count',()=>{
  const order=buybackSetup();
  const transfer=m.mockTransfer(BUYER,Address.zero(),n(1));
  h.handleTransfer(transfer);
  const e=m.mockPrizeBuybackBurned(KEY,BUYER,Address.fromString(m.LOTTERY),[n(1)],[points(30)],points(30),KEY);
  h.handleNativePrizeBuybackBurned(e);
  h.handleNativePrizeBuybackBurned(e);
  assert.entityCount('PrizeBuybackBurn',1);
  assert.fieldEquals('FixedProbabilityNFT',entityId(e,'nft',n(1)),'burned','true');
  assert.fieldEquals('FixedProbabilityNFT',entityId(e,'nft',n(1)),'exchanged','false');
  assert.fieldEquals('FixedProbabilityOrder',order,'claimedCount','2');
  assert.entityCount('FixedProbabilityNFT',2);
  assert.fieldEquals('PrizeBuybackBurn',e.address.concat(KEY).toHexString(),'totalPointsRaw',points(30).toString());
});
test('native entitlement without matching transfer burn is rejected',()=>{
  buybackSetup();
  h.handleNativePrizeBuybackBurned(m.mockPrizeBuybackBurned(KEY,BUYER,Address.fromString(m.LOTTERY),[n(1)],[points(30)],points(30),KEY));
},true);
test('native entitlement cannot use another NFT deployment or buyer',()=>{
  buybackSetup();h.handleTransfer(m.mockTransfer(BUYER,Address.zero(),n(1)));
  h.handleNativePrizeBuybackBurned(m.mockPrizeBuybackBurned(KEY,NEXT,Address.fromString(m.LOTTERY),[n(1)],[points(30)],points(30),KEY));
},true);

test('implementation upgrades keep the same deployment, NFT identities and reveal history',()=>{
  const order=buybackSetup();
  const first=m.mockUpgraded(NEXT);h.handleUpgraded(first);h.handleUpgraded(first);
  assert.fieldEquals('FixedProbabilityProxyState',deploymentId(first),'implementation',NEXT.toHexString());
  const implementation=Address.fromString('0x7777777777777777777777777777777777777777');
  const second=m.mockUpgraded(implementation);h.handleUpgraded(second);
  assert.entityCount('FixedProbabilityDeployment',1);assert.entityCount('FixedProbabilityProxyState',1);
  assert.fieldEquals('FixedProbabilityProxyState',deploymentId(first),'implementation',implementation.toHexString());
  assert.fieldEquals('FixedProbabilityNFT',entityId(first,'nft',n(1)),'currentOwner',BUYER.toHexString());
  assert.fieldEquals('FixedProbabilityOrder',order,'claimedCount','2');
  assert.fieldEquals('FixedProbabilityDraw',entityId(first,'draw',n(1)),'settled','true');
});

test('fixed sale schedule updates only the sale state and clears the deadline', () => {
  setup();
  const first = m.mockSaleSchedule(1, 2000000000, false);
  const id = entityId(first, 'series', n(1));
  h.handleFixedSeriesSaleScheduleChanged(first);
  assert.fieldEquals('FixedProbabilitySeries', id, 'expectedDelistAt', '2000000000');
  h.handleFixedSeriesSaleScheduleChanged(m.mockSaleSchedule(2, 0, true));
  assert.fieldEquals('FixedProbabilitySeries', id, 'saleScheduleRevision', '2');
  assert.fieldEquals('FixedProbabilitySeries', id, 'saleInactive', 'true');
  assert.assertTrue(FixedProbabilitySeries.load(id)!.expectedDelistAt === null);
});
