import {handleSupplierReleaseAction} from './_shared/supplier-release-actions.mts';

export const config={path:'/api/supplier-price-release-cancel'};
export default (request:Request)=>handleSupplierReleaseAction(request,'cancel');
