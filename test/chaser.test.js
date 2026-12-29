const test=require('node:test'),assert=require('node:assert');const{nextStep,emailFor,classifyReply,markPaid}=require('../lib/chaser');
const inv={number:'INV-1',client:'Acme',email:'a@b.c',amount:1200,currency:'USD',dueDate:'2026-12-20',paymentLink:'https://pay.example/1',status:'open',sentSteps:[-3,0]};
test('next escalates',()=>assert.equal(nextStep(inv,new Date('2026-12-27')).day,3));
test('email has payment link',()=>assert.match(emailFor(inv,{day:3,tone:'x'}).body,/pay\.example/));
test('classify',()=>{assert.equal(classifyReply('Paid, receipt attached'),'paid-claim');assert.equal(classifyReply('Will pay Friday'),'promise');assert.equal(classifyReply('Amount is wrong'),'dispute')});
test('paid stops',()=>assert.equal(nextStep(markPaid({...inv})),null));
