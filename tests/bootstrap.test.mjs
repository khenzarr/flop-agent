import {test} from 'node:test';
import assert from 'node:assert/strict';
import {bootstrapPhase,bootstrapDiscoveryConfig} from '../src/bootstrap.mjs';
const config={directoryFile:'preferred.json',modelPreference:['preferred'],bootstrap:{enabled:true,preferredBalanceRaw:'900',minimumEscrowRaw:'100',maximumMinimumRaw:'100',directoryFile:'starter.json',modelPreference:['starter'],channelDurationSeconds:600}};
const args={config,address:'payer',records:[],spendableRaw:'200'};
const record={paymentAddress:'payer',candidate:{routingPhase:'bootstrap'},status:'COMPLETE',settlementVerification:'FINALIZED_EXACT',journal:[{kind:'chain-submit'}]};
test('starter funds use the cheap pool while funded wallets retain the preferred directory',()=>{
 assert.equal(bootstrapPhase(args),'bootstrap');assert.equal(bootstrapPhase({...args,spendableRaw:'1000'}),'preferred');
 const starter=bootstrapDiscoveryConfig(config);assert.equal(starter.directoryFile,'starter.json');assert.equal(starter.paymentFloorRaw,'100');assert.equal(starter.maximumMinimumRaw,'100');assert.equal(config.directoryFile,'preferred.json');
});
test('a finalized starter payment waits for refill and cannot consume the remainder on another starter',()=>{
 assert.equal(bootstrapPhase({...args,records:[record],spendableRaw:'50'}),'wait-refill');
 assert.equal(bootstrapPhase({...args,records:[record],spendableRaw:'1000'}),'preferred');
});
test('an uncertain submitted starter never becomes a completed starter or another automatic paid attempt',()=>{
 assert.equal(bootstrapPhase({...args,records:[{...record,status:'UNKNOWN',settlementVerification:'UNVERIFIED'}]}),'bootstrap-pending');
});
test('another wallet history and unsigned no-send failures cannot activate refill mode',()=>{
 assert.equal(bootstrapPhase({...args,records:[{...record,paymentAddress:'another'}]}),'bootstrap');
 assert.equal(bootstrapPhase({...args,records:[{...record,status:'WAITING_FUNDS',journal:[]}]}),'bootstrap');
});
