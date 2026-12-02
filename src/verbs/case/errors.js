/** R2 聚合链路的输入/契约错误：CLI 只按码映射，不解析消息。 */
export class R2InputError extends Error {
    code = 2;
    constructor(message) {
        super(message);
        this.name = 'R2InputError';
    }
}
export class R2ContractError extends Error {
    code = 3;
    constructor(message) {
        super(message);
        this.name = 'R2ContractError';
    }
}
