.PHONY: install deploy deploy-loda

install:
	. "$$NVM_DIR/nvm.sh" && nvm use && npm install

deploy:
	. "$$NVM_DIR/nvm.sh" && nvm use && npx wrangler deploy --env=""

deploy-loda:
	. "$$NVM_DIR/nvm.sh" && nvm use && npx wrangler deploy --env loda
