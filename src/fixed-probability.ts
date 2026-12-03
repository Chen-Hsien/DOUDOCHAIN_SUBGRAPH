import { movePrize, prizeOrder } from "./wallet-prize-series";
export { handleNativePrizeBuybackBurned } from './fixed-probability-buyback';
import { Address, BigInt, Bytes, DataSourceTemplate, ethereum, store } from '@graphprotocol/graph-ts';
import {
  SeriesSaleScheduleChanged,
  Upgraded, Approval, ApprovalForAll, DrawSettled,
  EligibilityConsumed, EligibilityScopeRegistered, OrderAccountingFinalized,
  OrderRequested, OrderRequestedV2, DatabasePointsPurchaseMintedV2, OrderSettled, RandomnessStored, SeriesCreated,
  SeriesStatusChanged, Transfer, UpdateTicketStatus,
} from '../generated/templates/FixedProbabilityBuyback/FixedProbabilityLotteryBuyback';
import {
  FixedProbabilityProxyState, FixedProbabilitySeries, FixedProbabilityPrize, FixedProbabilityOrder,
  FixedProbabilityRequest, FixedProbabilityDraw, FixedProbabilityNFT,
  FixedProbabilityEligibilityScope, FixedProbabilityEligibilityUsage,
  FixedProbabilityEligibilityConsumption, FixedProbabilityPendingEligibility,
} from '../generated/schema';
import { audit, deploymentId, entityId, eventId, scopeId, uintKey, ZERO, ZERO_BYTES, UINT_MAX } from './fixed-probability-ids';
import { saveCouponPurchase } from './coupon-purchase';
import { contains, decodeConfig, prizeForRoll } from './fixed-probability-config';

function orderAt(e: ethereum.Event, id: BigInt): FixedProbabilityOrder {
  const order = FixedProbabilityOrder.load(entityId(e, 'order', id));
  assert(order != null, 'FixedProbability: missing order');
  return order!;
}
function orderByEntityId(id: string): FixedProbabilityOrder {
  const order = FixedProbabilityOrder.load(id);
  assert(order != null, 'FixedProbability: missing order');
  return order!;
}
function seriesAt(id: string): FixedProbabilitySeries {
  const series = FixedProbabilitySeries.load(id);
  assert(series != null, 'FixedProbability: missing series');
  return series!;
}
function drawAt(e: ethereum.Event, id: BigInt): FixedProbabilityDraw {
  const draw = FixedProbabilityDraw.load(entityId(e, 'draw', id));
  assert(draw != null, 'FixedProbability: missing draw');
  return draw!;
}
function statusName(value: i32): string {
  assert(value > 0 && value <= 4, 'FixedProbability: invalid series status');
  return ['NONE', 'DRAFT', 'ACTIVE', 'PAUSED', 'CLOSED'][value];
}
export function handleSeriesCreated(e: SeriesCreated): void {
  if (!audit(e, 'SeriesCreated')) return;
  const p = e.params, id = entityId(e, 'series', p.seriesId);
  assert(p.seriesId.gt(ZERO) && FixedProbabilitySeries.load(id) == null, 'FixedProbability: duplicate series');
  const s = new FixedProbabilitySeries(id);
  s.deployment = deploymentId(e); s.seriesId = p.seriesId; s.configHash = p.configHash;
  decodeConfig(s, p.configData);
  // As for ordinary series, resolve immutable public metadata in an IPFS file source.
  // File entities never write chain entities; consumers check contentHash against this series.
  if (s.contentURI.startsWith('ipfs://')) {
    const path = s.contentURI.slice(7);
    s.metadata = path;
    DataSourceTemplate.create('FixedProbabilitySeriesIpfsContent', [path]);
  }
  if (s.gateMode == 2 || s.gateMode == 3) {
    const scope = FixedProbabilityEligibilityScope.load(scopeId(e, s.eligibilityScope));
    assert(scope != null, 'FixedProbability: missing scope');
    assert(scope!.policyId.equals(s.eligibilityPolicyId) && scope!.maxEligibleDraws.equals(s.maxEligibleDraws), 'FixedProbability: scope conflict');
  }
  s.status = 'DRAFT'; s.acceptedDraws = ZERO;
  s.latestRevealAt = ZERO;
  s.latestRevealSortKey = uintKey(ZERO) + ':' + uintKey(p.seriesId);
  s.createdEvent = eventId(e); s.updatedEvent = eventId(e); s.save();
  const ids = s.prizeIds, weights = s.weights;
  let start = 0;
  for (let i = 0; i < ids.length; i++) {
    const prize = new FixedProbabilityPrize(id + ':prize:' + uintKey(ids[i]));
    prize.series = id; prize.prizeId = ids[i]; prize.prizeIndex = i;
    prize.weight = weights[i]; prize.intervalStart = start;
    start += weights[i]; prize.intervalEndExclusive = start; prize.save();
  }
}
export function handleSeriesStatusChanged(e: SeriesStatusChanged): void {
  if (!audit(e, 'SeriesStatusChanged')) return;
  const p = e.params, s = seriesAt(entityId(e, 'series', p.seriesId));
  if (p.previousStatus == 0) {
    // createSeries emits SeriesCreated, then NONE -> DRAFT in the same transaction.
    assert(p.nextStatus == 1 && s.status == 'DRAFT' && s.updatedEvent == s.createdEvent,
      'FixedProbability: invalid initialization');
  } else {
    assert(s.status == statusName(p.previousStatus), 'FixedProbability: previous status mismatch');
    // Match setSeriesStatus: NONE, CLOSED and unchanged transitions are rejected on-chain.
    assert(p.previousStatus < 4 && p.nextStatus > 0 && p.nextStatus <= 4 && p.previousStatus != p.nextStatus,
      'FixedProbability: invalid status transition');
  }
  s.status = statusName(p.nextStatus); s.updatedEvent = eventId(e); s.save();
}
export function handleEligibilityScopeRegistered(e: EligibilityScopeRegistered): void {
  if (!audit(e, 'EligibilityScopeRegistered')) return;
  const p = e.params, id = scopeId(e, p.scope);
  assert(!p.scope.equals(ZERO_BYTES) && !p.policyId.equals(ZERO_BYTES) && p.maxEligibleDraws.gt(ZERO), 'FixedProbability: invalid scope');
  assert(FixedProbabilityEligibilityScope.load(id) == null, 'FixedProbability: scope registered twice');
  const s = new FixedProbabilityEligibilityScope(id);
  s.deployment = deploymentId(e); s.scope = p.scope;
  s.policyId = p.policyId; s.maxEligibleDraws = p.maxEligibleDraws; s.save();
}
export function handleEligibilityConsumed(e: EligibilityConsumed): void {
  if (!audit(e, 'EligibilityConsumed')) return;
  const p = e.params, scopeKey = scopeId(e, p.scope);
  const scope = FixedProbabilityEligibilityScope.load(scopeKey);
  assert(scope != null && !p.eligibilityKey.equals(ZERO_BYTES), 'FixedProbability: missing scope/key');
  assert(p.quantity > 0 && p.quantity <= 10 && p.orderId.gt(ZERO), 'FixedProbability: consumption quantity');
  const usageId = scopeKey + ':key:' + p.eligibilityKey.toHexString();
  let usage = FixedProbabilityEligibilityUsage.load(usageId);
  if (usage == null) {
    usage = new FixedProbabilityEligibilityUsage(usageId);
    usage.scope = scopeKey; usage.eligibilityKey = p.eligibilityKey; usage.usedDraws = ZERO;
  }
  assert(p.usedAfter.equals(usage.usedDraws.plus(BigInt.fromI32(p.quantity))) && p.usedAfter.le(scope!.maxEligibleDraws), 'FixedProbability: usage mismatch');
  usage.usedDraws = p.usedAfter; usage.updatedEvent = eventId(e); usage.save();
  const c = new FixedProbabilityEligibilityConsumption(eventId(e));
  c.orderLocalId = p.orderId; c.scope = scopeKey; c.eligibilityKey = p.eligibilityKey;
  c.quantity = p.quantity; c.usedAfter = p.usedAfter; c.event = eventId(e); c.save();
  const id = entityId(e, 'order', p.orderId);
  assert(FixedProbabilityPendingEligibility.load(id) == null && FixedProbabilityOrder.load(id) == null, 'FixedProbability: duplicate consumption');
  const pending = new FixedProbabilityPendingEligibility(id);
  pending.consumption = c.id; pending.transactionHash = e.transaction.hash; pending.save();
}
export function handleOrderRequested(e: OrderRequested): void {
  processOrderRequested(e, ZERO, ZERO_BYTES, BigInt.fromI32(1));
}
export function handleOrderRequestedV2(e: OrderRequestedV2): void {
  assert(e.params.pricingVersion.equals(BigInt.fromI32(2)), 'FixedProbability: unsupported pricing version');
  processOrderRequested(e, e.params.couponDiscount, e.params.pricingSnapshotHash, e.params.pricingVersion);
}
function processOrderRequested(e: ethereum.Event, couponDiscount: BigInt, snapshotHash: Bytes, pricingVersion: BigInt): void {
  if (!audit(e, pricingVersion.equals(BigInt.fromI32(2)) ? 'OrderRequestedV2' : 'OrderRequested')) return;
  const values = e.parameters;
  const orderId = values[0].value.toBigInt(), requestId = values[1].value.toBigInt();
  const buyer = values[2].value.toAddress(), seriesId = values[3].value.toBigInt();
  const configHash = values[4].value.toBytes(), authorizationId = values[5].value.toBytes();
  const quantity = values[6].value.toI32(), firstDrawId = values[7].value.toBigInt();
  const grossPoints = values[8].value.toBigInt(), rebatePoints = values[9].value.toBigInt();
  const netPoints = values[10].value.toBigInt(), freeOrderChallenge = values[11].value.toBoolean();
  const eligibilityKey = values[12].value.toBytes(), levelAtRequest = values[13].value.toI32();
  const acceptedDrawsBefore = values[14].value.toBigInt();
  const id = entityId(e, 'order', orderId);
  const s = seriesAt(entityId(e, 'series', seriesId));
  assert(orderId.gt(ZERO) && FixedProbabilityOrder.load(id) == null && s.status == 'ACTIVE', 'FixedProbability: invalid request');
  assert(quantity > 0 && quantity <= s.maxBatchSize && firstDrawId.gt(ZERO), 'FixedProbability: invalid quantity');
  assert(configHash.equals(s.configHash) && acceptedDrawsBefore.equals(s.acceptedDraws), 'FixedProbability: request config/counter');
  const after = s.acceptedDraws.plus(BigInt.fromI32(quantity));
  assert(after.le(UINT_MAX) && (s.drawCap.equals(ZERO) || after.le(s.drawCap)), 'FixedProbability: draw cap');
  const gross = s.pricePoints.times(BigInt.fromI32(quantity));
  let rebate = ZERO;
  const quantities = s.discountQuantities, discounts = s.discountPoints;
  for (let i = 0; i < quantities.length; i++) if (quantity >= quantities[i]) rebate = discounts[i];
  assert(gross.le(UINT_MAX) && grossPoints.equals(gross) && rebatePoints.equals(rebate) && rebate.le(gross) && couponDiscount.le(gross.minus(rebate)) && netPoints.equals(gross.minus(rebate).minus(couponDiscount)), 'FixedProbability: quote mismatch');
  if (pricingVersion.equals(BigInt.fromI32(2))) {
    const unit = BigInt.fromString('1000000000000000000');
    assert(couponDiscount.gt(ZERO) && couponDiscount.mod(unit).equals(ZERO) && netPoints.ge(unit) && !snapshotHash.equals(ZERO_BYTES), 'FixedProbability: invalid coupon pricing');
  } else assert(couponDiscount.equals(ZERO), 'FixedProbability: legacy coupon');
  if (freeOrderChallenge) assert(netPoints.gt(ZERO) && (s.freeOrderMode == 2 || (s.freeOrderMode == 1 && after.le(s.freeOrderFirstDraws))), 'FixedProbability: challenge window');
  if (s.gateMode == 1 || s.gateMode == 3) assert(levelAtRequest >= s.minMemberLevel && levelAtRequest <= 5, 'FixedProbability: membership gate');
  const pending = FixedProbabilityPendingEligibility.load(id);
  if (s.gateMode == 2 || s.gateMode == 3) {
    assert(pending != null && pending!.transactionHash.equals(e.transaction.hash), 'FixedProbability: missing earlier consumption');
    const consumption = FixedProbabilityEligibilityConsumption.load(pending!.consumption)!;
    assert(consumption.orderLocalId.equals(orderId) && consumption.quantity == quantity && consumption.eligibilityKey.equals(eligibilityKey) && consumption.scope == scopeId(e, s.eligibilityScope), 'FixedProbability: consumption binding');
    consumption.order = id; consumption.save(); store.remove('FixedProbabilityPendingEligibility', id);
  } else assert(pending == null && eligibilityKey.equals(ZERO_BYTES), 'FixedProbability: unexpected consumption');
  const o = new FixedProbabilityOrder(id);
  o.deployment = deploymentId(e); o.orderId = orderId; o.series = s.id;
  o.buyer = buyer; o.authorizationId = authorizationId; o.configHash = configHash;
  o.requestId = requestId; o.quantity = quantity; o.firstDrawId = firstDrawId;
  o.grossPoints = grossPoints; o.rebatePoints = rebatePoints; o.netPoints = netPoints;
  o.couponDiscount = couponDiscount; o.debitNowPoints = grossPoints.minus(couponDiscount); o.pricingVersion = pricingVersion;
  if (pricingVersion.equals(BigInt.fromI32(2))) o.pricingSnapshotHash = snapshotHash;
  o.freeOrderChallenge = freeOrderChallenge; o.eligibilityKey = eligibilityKey;
  o.levelAtRequest = levelAtRequest; o.acceptedDrawsBefore = acceptedDrawsBefore;
  o.state = 'PENDING'; o.randomWords = []; o.accountingFinalized = false; o.claimedCount = 0;
  o.createdEvent = eventId(e); o.updatedEvent = eventId(e); o.save();
  const requestEntityId = entityId(e, 'request', requestId);
  assert(requestId.gt(ZERO) && FixedProbabilityRequest.load(requestEntityId) == null, 'FixedProbability: duplicate request');
  const request = new FixedProbabilityRequest(requestEntityId);
  request.requestId = requestId; request.order = id; request.save();
  for (let i = 0; i < quantity; i++) {
    const drawId = firstDrawId.plus(BigInt.fromI32(i));
    const drawKey = entityId(e, 'draw', drawId);
    assert(FixedProbabilityDraw.load(drawKey) == null, 'FixedProbability: duplicate draw');
    const draw = new FixedProbabilityDraw(drawKey);
    draw.deployment = deploymentId(e); draw.drawId = drawId; draw.order = id;
    draw.drawIndex = i; draw.settled = false; draw.claimed = false; draw.save();
  }
  s.acceptedDraws = after; s.updatedEvent = eventId(e); s.save();
}
export function handleRandomnessStored(e: RandomnessStored): void {
  if (!audit(e, 'RandomnessStored')) return;
  const p = e.params, o = orderAt(e, p.orderId);
  const request = FixedProbabilityRequest.load(entityId(e, 'request', p.requestId));
  assert(request != null && request!.order == o.id && p.requestId.equals(o.requestId), 'FixedProbability: request binding');
  assert(o.state == 'PENDING' && p.randomWords.length == o.quantity, 'FixedProbability: invalid randomness');
  o.randomWords = p.randomWords; o.state = 'RANDOM_READY';
  o.randomnessEvent = eventId(e); o.updatedEvent = eventId(e); o.save();
}
export function handleDrawSettled(e: DrawSettled): void {
  if (!audit(e, 'DrawSettled')) return;
  const p = e.params, o = orderAt(e, p.orderId), d = drawAt(e, p.drawId);
  assert(o.state == 'RANDOM_READY', 'FixedProbability: order is not ready');
  assert(!d.settled && d.claimed, 'FixedProbability: invalid draw settlement');
  assert(d.nft != null, 'FixedProbability: draw NFT is missing');
  assert(d.order == o.id, 'FixedProbability: draw order mismatch');
  assert(p.drawIndex >= 0 && p.drawIndex < o.quantity && d.drawIndex == p.drawIndex && p.drawId.equals(o.firstDrawId.plus(BigInt.fromI32(p.drawIndex))), 'FixedProbability: draw index');
  const roll = o.randomWords[p.drawIndex].mod(BigInt.fromI32(10000)).toI32();
  const expectedPrize = prizeForRoll(seriesAt(o.series), roll);
  const observedRoll = p.roll.toI32();
  assert(observedRoll == roll, 'FixedProbability: incorrect roll');
  assert(p.prizeId.equals(expectedPrize), 'FixedProbability: incorrect prize');
  d.settled = true; d.roll = observedRoll; d.prizeId = p.prizeId; d.settledEvent = eventId(e); d.save();
}
export function handleOrderSettled(e: OrderSettled): void {
  if (!audit(e, 'OrderSettled')) return;
  const p = e.params, o = orderAt(e, p.orderId), s = seriesAt(o.series);
  assert(o.state == 'RANDOM_READY', 'FixedProbability: invalid order settlement');
  let first = 65535;
  for (let i = 0; i < o.quantity; i++) {
    const d = drawAt(e, o.firstDrawId.plus(BigInt.fromI32(i)));
    assert(d.settled && d.order == o.id, 'FixedProbability: incomplete settlement');
    if (first == 65535 && o.freeOrderChallenge && contains(s.freeOrderPrizeIds, d.prizeId!)) first = i;
  }
  const won = first != 65535, refund = won ? o.netPoints : ZERO;
  assert(p.freeOrderWon == won && p.firstTriggerIndex == first && p.refundPoints.equals(refund), 'FixedProbability: incorrect refund');
  o.freeOrderWon = won; o.firstTriggerIndex = first; o.refundPoints = refund;
  o.finalPointsConsumed = o.netPoints.minus(refund); o.state = 'SETTLED';
  o.settledEvent = eventId(e); o.updatedEvent = eventId(e); o.save();
  s.latestRevealAt = e.block.timestamp;
  s.latestRevealSortKey = uintKey(e.block.timestamp) + ':' + uintKey(s.seriesId);
  s.save();
}
export function handleOrderAccountingFinalized(e: OrderAccountingFinalized): void {
  if (!audit(e, 'OrderAccountingFinalized')) return;
  const p = e.params, o = orderAt(e, p.orderId);
  assert(o.state == 'SETTLED' && !o.accountingFinalized, 'FixedProbability: invalid accounting');
  assert(p.buyer.equals(o.buyer) && p.refundPoints.equals(o.refundPoints!) && p.finalPointsConsumed.equals(o.finalPointsConsumed!), 'FixedProbability: accounting binding');
  assert(p.membershipRewardPoints.le(p.finalPointsConsumed) && p.previousLevel <= 5 && p.newLevel <= 5, 'FixedProbability: membership response');
  if (p.finalPointsConsumed.equals(ZERO)) assert(p.membershipRewardPoints.equals(ZERO), 'FixedProbability: refunded reward');
  if (o.netPoints.equals(ZERO)) assert(p.previousLevel == 0 && p.newLevel == 0 && p.expiresAt.equals(ZERO), 'FixedProbability: free consumption snapshot');
  o.accountingFinalized = true; o.membershipConsumptionId = p.membershipConsumptionId;
  o.observedMembershipRewardPoints = p.membershipRewardPoints;
  o.previousLevel = p.previousLevel; o.newLevel = p.newLevel; o.expiresAt = p.expiresAt;
  o.accountingEvent = eventId(e); o.updatedEvent = eventId(e); o.save();
  // MembershipV2Member is owned by the existing membership template. Never increment it here.
}
export function handleTransfer(e: Transfer): void {
  if (!audit(e, 'Transfer')) return;
  const p = e.params, d = drawAt(e, p.tokenId), id = entityId(e, 'nft', p.tokenId);
  let nft = FixedProbabilityNFT.load(id);
  if (p.from.equals(Address.zero())) {
    assert(nft == null && !d.claimed && !d.settled, 'FixedProbability: duplicate/late mint');
    nft = new FixedProbabilityNFT(id); nft.deployment = deploymentId(e); nft.tokenId = p.tokenId;
    nft.draw = d.id; nft.mintRecipient = p.to; nft.claimRecipient = p.to;
    assert(!p.to.equals(Address.zero()), 'FixedProbability: zero mint');
    nft.burned = false;
    nft.mintEvent = eventId(e); nft.claimEvent = eventId(e); nft.exchanged = false;
    d.claimed = true; d.initialRecipient = p.to; d.nft = id; d.claimEvent = eventId(e); d.save();
    const order = orderByEntityId(d.order);
    order.claimedCount += 1; assert(order.claimedCount <= order.quantity, 'FixedProbability: mint count');
    order.updatedEvent = eventId(e); order.save();
  } else {
    assert(nft != null && !nft!.burned && nft!.currentOwner.equals(p.from), 'FixedProbability: transfer owner mismatch');
    if (p.to.equals(Address.zero())) {
      assert(d.settled && !nft!.exchanged, 'FixedProbability: ineligible burn');
      nft!.burned=true; nft!.burnedBy=p.from; nft!.burnedEvent=eventId(e);
    }
  }
  const seriesId = seriesAt(orderByEntityId(d.order).series).seriesId;
  nft!.prizeOrder = prizeOrder(seriesId, p.tokenId);
  nft!.prizeSeries = movePrize(nft!.prizeSeries, e.address, p.to, seriesId);
  nft!.currentOwner = p.to; nft!.lastTransferEvent = eventId(e); nft!.save();
}
export function handleUpdateTicketStatus(e: UpdateTicketStatus): void {
  if (!audit(e, 'UpdateTicketStatus')) return;
  const p = e.params, d = drawAt(e, p.tokenID);
  const order = orderByEntityId(d.order);
  assert(p.seriesID.equals(seriesAt(order.series).seriesId), 'FixedProbability: ticket series mismatch');
  if (p.tokenRevealed) {
    assert(d.settled, 'FixedProbability: ticket reveal before settlement');
    assert(p.tokenRevealedPrize.equals(d.prizeId!), 'FixedProbability: reveal mismatch');
  }
  const nft = FixedProbabilityNFT.load(entityId(e, 'nft', p.tokenID));
  assert(nft != null, 'FixedProbability: missing NFT');
  if (p.tokenExchange) nft!.exchanged = true;
  nft!.save();
}
export function handleApproval(e: Approval): void { audit(e, 'Approval'); }
export function handleApprovalForAll(e: ApprovalForAll): void { audit(e, 'ApprovalForAll'); }

export function handleUpgraded(e: Upgraded): void {
  if(!audit(e,'Upgraded')) return;
  const id=deploymentId(e);
  let state=FixedProbabilityProxyState.load(id);
  if(state==null) {state=new FixedProbabilityProxyState(id);state.deployment=id;}
  state.implementation=e.params.implementation;
  state.upgradeEvent=eventId(e);
  state.save();
}

export function handleDatabasePointsPurchaseMintedV2(e: DatabasePointsPurchaseMintedV2): void {
  saveCouponPurchase(e, 'FIXED_PROBABILITY');
}

export function handleFixedSeriesSaleScheduleChanged(event: SeriesSaleScheduleChanged): void {
  if (!audit(event, 'SeriesSaleScheduleChanged')) return;
  let series = seriesAt(entityId(event, 'series', event.params.seriesId));
  series!.expectedDelistAt = event.params.expectedDelistAt.isZero() ? null : event.params.expectedDelistAt;
  series!.saleScheduleRevision = event.params.revision;
  series!.saleInactive = event.params.inactive;
  series!.save();
}
