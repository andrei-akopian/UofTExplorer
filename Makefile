.PHONY: clear_zip frontend

BUILDPLATFORM = linux/amd64
# BUILDPLATFORM = linux/arm64

help:
	@echo "Please enter subcommand on what to make."
	@echo "make docker-full\ttwo-stage docker build (npm only in build stage, no local npm needed)"
	@echo "make docker-minimal\tpiggy back of local npm to build minimal docker image"
	@echo "make zip\tsame as docker minimal, but a zip that might be easier to move around"

docker-full:
	docker build --platform $(BUILDPLATFORM) -f Dockerfile \
		--build-arg COMMIT_HASH=$$(git rev-parse --short HEAD) \
		--build-arg GIT_TAG=$$(git describe --tags --abbrev=0 2>/dev/null || echo untagged) \
		--build-arg REPO_URL=$$(git remote get-url origin) -t uoftexplorer .
	@echo "run using: docker run -p 80:80 uoftexplorer"
	@echo "publish using"
	@echo "docker tag uoftexplorer ghcr.io/andrei-akopian/uoftexplorer:full"
	@echo "docker push ghcr.io/andrei-akopian/uoftexplorer:full"

docker-minimal: frontend
	docker build --platform $(BUILDPLATFORM) -f MinimalDockerfile -t uoftexplorer .
	@echo "run using: docker run -p 80:80 uoftexplorer"
	@echo "publish using"
	@echo "docker tag uoftexplorer ghcr.io/andrei-akopian/uoftexplorer:minimal"
	@echo "docker push ghcr.io/andrei-akopian/uoftexplorer:minimal"

zip: clear_zip frontend
	cp minimal_requirements.txt zip_build/minimal_requirements.txt 
	cp start.sh zip_build/start.sh
	cp -r data zip_build/data
	cp -r core zip_build/core
	cp -r server zip_build/server
	cp -r schedule_builder zip_build/schedule_builder
	mkdir zip_build/frontend
	cp -r frontend/dist zip_build/frontend/dist
	cp __main__.py zip_build/__main__.py
	cp __init__.py zip_build/__init__.py
	zip -r zip_build.zip zip_build/
	@echo "Run start.sh wherever you are deploying."

clear_zip:
	mkdir -p zip_build
	touch zip_build/dummy.txt
	rm -r zip_build
	mkdir -p zip_build
	rm -f zip_build.zip

frontend: frontend/src
	cd frontend && npm install
	cd frontend && npm run build

fly-deploy:
	fly deploy -c deploy_configs/fly.toml