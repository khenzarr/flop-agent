import {randomInt,randomUUID} from 'node:crypto';
export function randomTask(){
 const id=randomUUID(),kind=randomInt(4),a=randomInt(10,900),b=randomInt(10,900);
 if(kind===0)return {id,kind:'arithmetic',prompt:'Calculate '+a+' + '+b+'. Reply with only the integer result. No explanations. /no_think',expected:String(a+b)};
 if(kind===1){const values=Array.from({length:5},()=>randomInt(1,1000));return {id,kind:'sorting',prompt:'Sort these numbers in ascending order. Return only a JSON array: '+JSON.stringify(values)+'. /no_think',expected:JSON.stringify([...values].sort((a,b)=>a-b))};}
 if(kind===2){const n=randomInt(4,40);return {id,kind:'unit-conversion',prompt:'Convert '+n+' hours to minutes. Reply with only the integer number of minutes. /no_think',expected:String(n*60)};}
 return {id,kind:'structured-extraction',prompt:'Extract the product and quantity from this inventory note. Return only JSON with keys product and quantity. Note: Received '+a+' boxes of bolts. /no_think',expected:JSON.stringify({product:'bolts',quantity:a})};
}
export function assessOutput(task,reply){
 if(typeof reply!=='string')return {format:'unverified',correct:false};
 const text=reply.trim();let correct=text===task.expected;
 if(task.kind==='sorting'||task.kind==='structured-extraction'){try{const got=JSON.parse(text),want=JSON.parse(task.expected);correct=task.kind==='sorting'?JSON.stringify(got)===JSON.stringify(want):got.product===want.product&&got.quantity===want.quantity&&Object.keys(got).length===2;}catch{correct=false;}}
 return {format:correct?'exact':'does-not-match',correct};
}
